package xwechat

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"amicite-protocol/internal/sqlcipher4"
)

func TestExtractCanonicalWxidAndSlotDiscovery(t *testing.T) {
	wxid, ok := ExtractCanonicalWxidFromDirName("wxid_wpmp5zoekljn22_8a9f")
	if !ok || wxid != "wxid_wpmp5zoekljn22" {
		t.Fatalf("unexpected canonical wxid: ok=%v wxid=%q", ok, wxid)
	}
	if _, ok := ExtractCanonicalWxidFromDirName("all_users"); ok {
		t.Fatalf("all_users directory must be ignored")
	}

	tmp := t.TempDir()
	contactPath := filepath.Join(tmp, "slots", "slot_1", "Documents", "xwechat_files", "wxid_open123_a1b2", "db_storage", "contact", "contact.db")
	if err := os.MkdirAll(filepath.Dir(contactPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(contactPath, make([]byte, sqlcipher4.DefaultPageSize), 0o600); err != nil {
		t.Fatal(err)
	}

	host := NewHost(HostConfig{DataDir: tmp})
	defer host.Close()

	accounts, err := host.ListAccounts(nil)
	if err != nil {
		t.Fatalf("ListAccounts failed: %v", err)
	}
	if len(accounts) != 1 || accounts[0].Wxid != "wxid_open123" || !accounts[0].HaveChat {
		t.Fatalf("unexpected discovered accounts: %+v", accounts)
	}
}

func TestDecodeXWDToPNGAndJPEG(t *testing.T) {
	const w, h = 16, 16
	const hdrLen = 108
	raw := make([]byte, hdrLen+w*h*4)
	binary.BigEndian.PutUint32(raw[0:4], hdrLen)
	binary.BigEndian.PutUint32(raw[4:8], xwdHeaderVersion)
	binary.BigEndian.PutUint32(raw[8:12], zPixmapFormat)
	binary.BigEndian.PutUint32(raw[16:20], w)
	binary.BigEndian.PutUint32(raw[20:24], h)
	binary.BigEndian.PutUint32(raw[28:32], 0) // LSBFirst
	binary.BigEndian.PutUint32(raw[44:48], 32)
	binary.BigEndian.PutUint32(raw[48:52], w*4)
	binary.BigEndian.PutUint32(raw[56:60], 0x00ff0000)
	binary.BigEndian.PutUint32(raw[60:64], 0x0000ff00)
	binary.BigEndian.PutUint32(raw[64:68], 0x0000ff00>>8)

	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			off := hdrLen + (y*w+x)*4
			px := uint32(0x00ffffff)
			if x >= 4 && x < 12 && y >= 4 && y < 12 && ((x+y)%2 == 0) {
				px = 0x00000000
			}
			binary.LittleEndian.PutUint32(raw[off:off+4], px)
		}
	}

	crop := image.Rect(4, 4, 12, 12)
	pngBytes, nonBlank, err := DecodeXWDToPNG(raw, &crop)
	if err != nil || !nonBlank {
		t.Fatalf("DecodeXWDToPNG failed: err=%v nonBlank=%v", err, nonBlank)
	}
	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil || img.Bounds().Dx() != 8 || img.Bounds().Dy() != 8 {
		t.Fatalf("expected 8x8 cropped QR PNG, err=%v", err)
	}

	jpgBytes, jw, jh, err := DecodeXWDToJPEG(raw, 80)
	if err != nil || jw != w || jh != h {
		t.Fatalf("DecodeXWDToJPEG failed: err=%v %dx%d", err, jw, jh)
	}
	if _, err := jpeg.Decode(bytes.NewReader(jpgBytes)); err != nil {
		t.Fatalf("jpeg.Decode failed: %v", err)
	}
}

func TestEndToEndSQLCipher4WeChat4ArchiveSyncAndWALIncrementalTrigger(t *testing.T) {
	tmp := t.TempDir()
	storageDir := filepath.Join(tmp, "slots", "slot_1", "Documents", "xwechat_files", "wxid_johntao_9f2a", "db_storage")
	if err := os.MkdirAll(filepath.Join(storageDir, "contact"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(storageDir, "message"), 0o755); err != nil {
		t.Fatal(err)
	}

	plainContactPath := filepath.Join(tmp, "plain_contact.db")
	plainMsgBasePath := filepath.Join(tmp, "plain_message_base.db")
	plainMsgNextPath := filepath.Join(tmp, "plain_message_next.db")

	pyScript := `
import sqlite3, sys, hashlib, struct, shutil

def init_sqlcipher_reserved_db(path):
    seed = sqlite3.connect(path)
    seed.execute("PRAGMA page_size = 4096;")
    seed.execute("PRAGMA journal_mode = DELETE;")
    seed.execute("CREATE TABLE _seed (x INT);")
    seed.execute("DROP TABLE _seed;")
    seed.execute("VACUUM;")
    seed.close()
    with open(path, "rb") as f:
        page = bytearray(f.read())
    page[20] = 80  # 80 reserved bytes per page (IV 16B + HMAC-SHA512 64B)
    struct.pack_into(">H", page, 105, 4016)
    with open(path, "wb") as f:
        f.write(page)

cpath, mbase, mnext = sys.argv[1], sys.argv[2], sys.argv[3]
init_sqlcipher_reserved_db(cpath)
init_sqlcipher_reserved_db(mbase)

c = sqlite3.connect(cpath)
c.execute("PRAGMA journal_mode = DELETE;")
c.execute("CREATE TABLE contact (id INTEGER PRIMARY KEY, username TEXT, nick_name TEXT, remark TEXT, alias TEXT, small_head_url TEXT, local_type INTEGER);")
c.execute("INSERT INTO contact (username, nick_name, remark, alias, small_head_url, local_type) VALUES ('wxid_johntao', 'John Tao', '', 'JohnTao2004', '/avatar/self.png', 1);")
c.execute("INSERT INTO contact (username, nick_name, remark, alias, small_head_url, local_type) VALUES ('wxid_alice', 'Alice', '阿丽丝', 'alice_wx', '/avatar/alice.png', 3);")
c.execute("INSERT INTO contact (username, nick_name, remark, alias, small_head_url, local_type) VALUES ('123456@chatroom', '兰言开源先锋群', '', '', '', 2);")
c.commit()
c.close()

m = sqlite3.connect(mbase)
m.execute("PRAGMA journal_mode = DELETE;")
m.execute("CREATE TABLE Name2Id (user_name TEXT);")
m.execute("INSERT INTO Name2Id (rowid, user_name) VALUES (1, 'wxid_johntao'), (2, 'wxid_alice'), (3, '123456@chatroom');")

h_alice = hashlib.md5(b"wxid_alice").hexdigest()
m.execute(f"CREATE TABLE Msg_{h_alice} (local_id INTEGER PRIMARY KEY, server_id INTEGER, local_type INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT);")
m.execute(f"INSERT INTO Msg_{h_alice} (server_id, local_type, real_sender_id, create_time, message_content) VALUES (10001, 1, 2, 1735500010, '你好，兰言开源版速度太快了！');")
m.execute(f"INSERT INTO Msg_{h_alice} (server_id, local_type, real_sender_id, create_time, message_content) VALUES (10002, 1, 1, 1735500025, '彻底干掉闭源收费限制，开源精神永存！');")

h_grp = hashlib.md5(b"123456@chatroom").hexdigest()
m.execute(f"CREATE TABLE Msg_{h_grp} (local_id INTEGER PRIMARY KEY, server_id INTEGER, local_type INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT);")
m.execute(f"INSERT INTO Msg_{h_grp} (server_id, local_type, real_sender_id, create_time, message_content) VALUES (20001, 1, 2, 1735500099, 'wxid_alice:\n群聊实时解密同步也打通了！');")
m.commit()
m.close()

# Create next snapshot representing a live WAL incremental write (new message 10003 in Msg_alice)
shutil.copy2(mbase, mnext)
m2 = sqlite3.connect(mnext)
m2.execute("PRAGMA journal_mode = DELETE;")
m2.execute(f"INSERT INTO Msg_{h_alice} (server_id, local_type, real_sender_id, create_time, message_content) VALUES (10003, 1, 2, 1735500200, '来自实时 WAL 增量帧的第三条消息！');")
m2.commit()
m2.close()
`
	if out, err := exec.Command("python3", "-B", "-c", pyScript, plainContactPath, plainMsgBasePath, plainMsgNextPath).CombinedOutput(); err != nil {
		t.Fatalf("python3 fixture failed: %v (%s)", err, string(out))
	}

	// Derive per-DB SQLCipher 4 keys from a single 32-byte account passphrase (matching real WeChat 4.1+!)
	passphrase := make([]byte, sqlcipher4.KeySize)
	_, _ = rand.Read(passphrase)
	passphraseHex := hex.EncodeToString(passphrase)

	encryptWithPassphrase := func(srcPlain, dstEnc string) ([]byte, []byte) {
		plain, err := os.ReadFile(srcPlain)
		if err != nil {
			t.Fatal(err)
		}
		salt := make([]byte, sqlcipher4.SaltSize)
		_, _ = rand.Read(salt)
		derivedKey := sqlcipher4.DeriveRawKeyFromPassphrase(passphrase, salt)
		enc, err := sqlcipher4.EncryptDatabasePages(derivedKey, salt, plain)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dstEnc, enc, 0o600); err != nil {
			t.Fatal(err)
		}
		return derivedKey, salt
	}

	_, _ = encryptWithPassphrase(plainContactPath, filepath.Join(storageDir, "contact", "contact.db"))
	msgEncPath := filepath.Join(storageDir, "message", "message_0.db")
	msgKey, msgSalt := encryptWithPassphrase(plainMsgBasePath, msgEncPath)

	host := NewHost(HostConfig{DataDir: tmp})
	defer host.Close()

	// Bind account passphrase via ConfigureAccountKey -> derives & verifies both DBs
	verified, err := host.ConfigureAccountKey("wxid_johntao", passphraseHex, "")
	if err != nil || verified != 2 {
		t.Fatalf("ConfigureAccountKey failed: verified=%d err=%v", verified, err)
	}

	accounts, err := host.ListAccounts(nil)
	if err != nil || len(accounts) != 1 {
		t.Fatalf("ListAccounts failed: %v %+v", err, accounts)
	}
	if accounts[0].Nickname != "John Tao" || accounts[0].Alias != "JohnTao2004" {
		t.Fatalf("expected self profile enriched from encrypted contact.db, got %+v", accounts[0])
	}

	sessions := host.ListArchiveSessions("wxid_johntao")
	if len(sessions) != 2 {
		t.Fatalf("expected 2 decrypted sessions, got %d: %+v", len(sessions), sessions)
	}
	aliceMsgs, total := host.QueryArchiveMessages("wxid_johntao", "wxid_alice", 1, 50)
	if total != 2 || len(aliceMsgs) != 2 {
		t.Fatalf("unexpected alice messages before WAL: total=%d msgs=%+v", total, aliceMsgs)
	}

	// Now write an encrypted `message_0.db-wal` containing the modified/appended pages from plainMsgNextPath WITHOUT touching message_0.db!
	nextPlain, err := os.ReadFile(plainMsgNextPath)
	if err != nil {
		t.Fatal(err)
	}
	nextPages := uint32(len(nextPlain) / sqlcipher4.DefaultPageSize)
	var walBuf bytes.Buffer
	walHdr := make([]byte, sqlcipher4.WALHeaderSize)
	binary.BigEndian.PutUint32(walHdr[0:4], sqlcipher4.WALMagicLE)
	binary.BigEndian.PutUint32(walHdr[4:8], 3007000)
	binary.BigEndian.PutUint32(walHdr[8:12], sqlcipher4.DefaultPageSize)
	binary.BigEndian.PutUint32(walHdr[16:20], 0xAABBCCDD)
	binary.BigEndian.PutUint32(walHdr[20:24], 0x11223344)
	walBuf.Write(walHdr)
	for pg := uint32(1); pg <= nextPages; pg++ {
		pSlice := nextPlain[(pg-1)*sqlcipher4.DefaultPageSize : pg*sqlcipher4.DefaultPageSize]
		encFrame, ferr := sqlcipher4.EncryptWALFrame(msgKey, msgSalt, pSlice, pg)
		if ferr != nil {
			t.Fatal(ferr)
		}
		fh := make([]byte, sqlcipher4.WALFrameHeaderSize)
		binary.BigEndian.PutUint32(fh[0:4], pg)
		if pg == nextPages {
			binary.BigEndian.PutUint32(fh[4:8], nextPages) // commit frame!
		}
		binary.BigEndian.PutUint32(fh[8:12], 0xAABBCCDD)
		binary.BigEndian.PutUint32(fh[12:16], 0x11223344)
		walBuf.Write(fh)
		walBuf.Write(encFrame)
	}
	if err := os.WriteFile(msgEncPath+"-wal", walBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	// TriggerIncrementalSync must detect message_0.db-wal, replay encrypted WAL frames, and surface the 3rd message!
	trigRes, err := host.TriggerIncrementalSync(context.Background(), "wxid_johntao")
	if err != nil {
		t.Fatalf("TriggerIncrementalSync failed: %v", err)
	}
	if !trigRes.HaveChat || trigRes.Messages != 4 || trigRes.LastTime != 1735500200 {
		t.Fatalf("unexpected TriggerIncrementalSync result after WAL append: %+v", trigRes)
	}
	aliceAfterWAL, totalAfterWAL := host.QueryArchiveMessages("wxid_johntao", "wxid_alice", 1, 50)
	if totalAfterWAL != 3 || aliceAfterWAL[2].Content != "来自实时 WAL 增量帧的第三条消息！" {
		t.Fatalf("expected 3rd message from encrypted WAL, got total=%d msgs=%+v", totalAfterWAL, aliceAfterWAL)
	}
}

func TestExtractQRImageFromMemoryChunkBinarizesGreyishQRToCrispBlackAndWhite(t *testing.T) {
	// 1. Blurred low-contrast grey placeholder PNG must be strictly rejected
	placeholder := image.NewNRGBA(image.Rect(0, 0, 185, 185))
	for y := 0; y < 185; y++ {
		for x := 0; x < 185; x++ {
			v := uint8(210)
			if ((x/8)+(y/8))%2 == 0 {
				v = 190
			}
			placeholder.SetNRGBA(x, y, color.NRGBA{R: v, G: v, B: v, A: 255})
		}
	}
	var phBuf bytes.Buffer
	if err := png.Encode(&phBuf, placeholder); err != nil {
		t.Fatal(err)
	}

	// 2. Washed-out / greyish semi-transparent NRGBA QR matrix (simulating grey dark modules alpha=165 -> lum ~90 on white)
	qrImg := image.NewNRGBA(image.Rect(0, 0, 185, 185))
	for y := 0; y < 185; y++ {
		for x := 0; x < 185; x++ {
			mx, my := x/5, y/5
			dark := ((mx*7 + my*13 + (mx ^ my)) % 3) == 0
			if dark {
				qrImg.SetNRGBA(x, y, color.NRGBA{R: 0, G: 0, B: 0, A: 165}) // composites to mid-grey ~90!
			} else {
				qrImg.SetNRGBA(x, y, color.NRGBA{R: 238, G: 238, B: 238, A: 255}) // off-white grey background!
			}
		}
	}
	var qrBuf bytes.Buffer
	if err := png.Encode(&qrBuf, qrImg); err != nil {
		t.Fatal(err)
	}

	heap := make([]byte, 0, 131072)
	noise := make([]byte, 4096)
	_, _ = rand.Read(noise)
	heap = append(heap, noise...)
	heap = append(heap, phBuf.Bytes()...)
	heap = append(heap, noise...)

	if _, ok := ExtractQRImageFromMemoryChunk(heap); ok {
		t.Fatalf("blurred low-contrast placeholder PNG must NOT be accepted as a QR code")
	}

	heap = append(heap, qrBuf.Bytes()...)
	heap = append(heap, noise...)

	uri, ok := ExtractQRImageFromMemoryChunk(heap)
	if !ok || !strings.HasPrefix(uri, "data:image/png;base64,") {
		t.Fatalf("expected valid QR data URI extracted from heap, ok=%v uri=%q", ok, uri)
	}
	rawOut, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(uri, "data:image/png;base64,"))
	if err != nil {
		t.Fatal(err)
	}
	outImg, err := png.Decode(bytes.NewReader(rawOut))
	if err != nil {
		t.Fatal(err)
	}
	// Verify 2x upscaled dimensions (>= 360x360) AND 100% pure black (#000000) / pure white (#FFFFFF) pixels with zero grey haze!
	if outImg.Bounds().Dx() < 360 || outImg.Bounds().Dy() < 360 {
		t.Fatalf("expected 2x integer-upscaled crisp QR >= 360px, got %v", outImg.Bounds())
	}
	blackPx, whitePx, greyPx := 0, 0, 0
	b := outImg.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, _ := outImg.At(x, y).RGBA()
			switch {
			case r == 0 && g == 0 && bl == 0:
				blackPx++
			case r == 0xffff && g == 0xffff && bl == 0xffff:
				whitePx++
			default:
				greyPx++
			}
		}
	}
	if greyPx != 0 || blackPx == 0 || whitePx == 0 {
		t.Fatalf("expected 0 grey pixels after EnhanceQRImage binarization, got black=%d white=%d grey=%d", blackPx, whitePx, greyPx)
	}
}
