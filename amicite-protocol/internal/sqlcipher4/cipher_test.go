package sqlcipher4

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"testing"
)

func TestSQLCipher4MemoryKeyScanAndFullDatabaseDecryption(t *testing.T) {
	// 1. Construct a valid 2-page plaintext SQLite 3 database buffer (8192 bytes)
	plainDB := make([]byte, DefaultPageSize*2)
	copy(plainDB[:16], SQLiteHeaderMagic)
	plainDB[16] = 0x10 // page_size = 4096 (0x1000 BE)
	plainDB[17] = 0x00
	plainDB[20] = byte(ReserveSize) // 80 reserved bytes per page for IV + HMAC-SHA512
	copy(plainDB[128:], []byte("CREATE TABLE Msg (localId INTEGER PRIMARY KEY, StrTalker TEXT, StrContent TEXT)"))
	copy(plainDB[DefaultPageSize+64:], []byte("开源精神永存：彻底摆脱闭源微备份收费限制！"))

	rawKey := make([]byte, KeySize)
	dbSalt := make([]byte, SaltSize)
	_, _ = rand.Read(rawKey)
	_, _ = rand.Read(dbSalt)

	encDB, err := EncryptDatabasePages(rawKey, dbSalt, plainDB)
	if err != nil {
		t.Fatalf("EncryptDatabasePages failed: %v", err)
	}
	if bytes.Equal(encDB[:16], SQLiteHeaderMagic) {
		t.Fatalf("encrypted DB header must be random salt, not plaintext SQLite magic")
	}

	// 2. Test Strategy 1: Recover key from simulated WCDB x'<64hex><32hex>' heap memory
	fakeHeap1 := make([]byte, 256*1024)
	_, _ = rand.Read(fakeHeap1)
	wcdbPragma := "PRAGMA key = \"x'" + hex.EncodeToString(rawKey) + hex.EncodeToString(dbSalt) + "'\";"
	copy(fakeHeap1[98304:], []byte(wcdbPragma))

	recovered1, ok := FindKeyInMemoryBuffer(fakeHeap1, encDB[:DefaultPageSize])
	if !ok || !bytes.Equal(recovered1, rawKey) {
		t.Fatalf("Strategy 1 failed to recover raw key from WCDB pragma heap")
	}

	// 3. Test Strategy 2: Recover key from simulated binary CipherContext struct (raw 32B key + 16B salt nearby)
	fakeHeap2 := make([]byte, 256*1024)
	_, _ = rand.Read(fakeHeap2)
	copy(fakeHeap2[65536:], rawKey)
	copy(fakeHeap2[65536+48:], dbSalt)

	recovered2, ok := FindKeyInMemoryBuffer(fakeHeap2, encDB[:DefaultPageSize])
	if !ok || !bytes.Equal(recovered2, rawKey) {
		t.Fatalf("Strategy 2 failed to recover raw key from binary CipherContext struct")
	}

	// 4. Decrypt full multi-page SQLCipher 4 database and verify plaintext SQLite 3 magic & payload
	decryptedDB, err := DecryptDatabasePages(recovered2, encDB)
	if err != nil {
		t.Fatalf("DecryptDatabasePages failed: %v", err)
	}
	if !bytes.Equal(decryptedDB[:16], SQLiteHeaderMagic) {
		t.Fatalf("decrypted DB missing SQLite format 3 header")
	}
	if !bytes.Contains(decryptedDB[DefaultPageSize:], []byte("开源精神永存：彻底摆脱闭源微备份收费限制！")) {
		t.Fatalf("page 2 payload mismatch after SQLCipher 4 decryption")
	}

	// Tampering with ciphertext must fail HMAC-SHA512 authentication
	encDB[DefaultPageSize+10] ^= 0xFF
	if _, err := DecryptDatabasePages(recovered2, encDB); err == nil {
		t.Fatalf("expected ErrHMACMismatch on tampered ciphertext")
	}
}

func TestApplyEncryptedWALFramesWithCommitIsolation(t *testing.T) {
	basePlain := make([]byte, DefaultPageSize*2)
	copy(basePlain[:16], SQLiteHeaderMagic)
	basePlain[16] = 0x10
	basePlain[20] = byte(ReserveSize)
	copy(basePlain[DefaultPageSize+32:], []byte("OLD_PAGE2_PAYLOAD"))

	rawKey := make([]byte, KeySize)
	dbSalt := make([]byte, SaltSize)
	_, _ = rand.Read(rawKey)
	_, _ = rand.Read(dbSalt)

	// Build a 3-frame WAL:
	// - Frame 1: page 2 updated (uncommitted intermediate, commitPages=0)
	// - Frame 2: page 3 appended (committed! commitPages=3)
	// - Frame 3: page 2 updated in uncommitted trailing tx (commitPages=0 -> must NOT be applied!)
	var wal bytes.Buffer
	walHdr := make([]byte, WALHeaderSize)
	binary.BigEndian.PutUint32(walHdr[0:4], WALMagicLE)
	binary.BigEndian.PutUint32(walHdr[4:8], 3007000)
	binary.BigEndian.PutUint32(walHdr[8:12], DefaultPageSize)
	binary.BigEndian.PutUint32(walHdr[16:20], 0xCAFEBABE)
	binary.BigEndian.PutUint32(walHdr[20:24], 0x12345678)
	wal.Write(walHdr)

	appendFrame := func(pageNo, commitPages, salt1, salt2 uint32, text string) {
		p := make([]byte, DefaultPageSize)
		copy(p[32:], []byte(text))
		encPage, err := EncryptWALFrame(rawKey, dbSalt, p, pageNo)
		if err != nil {
			t.Fatal(err)
		}
		fh := make([]byte, WALFrameHeaderSize)
		binary.BigEndian.PutUint32(fh[0:4], pageNo)
		binary.BigEndian.PutUint32(fh[4:8], commitPages)
		binary.BigEndian.PutUint32(fh[8:12], salt1)
		binary.BigEndian.PutUint32(fh[12:16], salt2)
		wal.Write(fh)
		wal.Write(encPage)
	}

	appendFrame(2, 0, 0xCAFEBABE, 0x12345678, "COMMITTED_WAL_PAGE2_NEW_MSG")
	appendFrame(3, 3, 0xCAFEBABE, 0x12345678, "COMMITTED_WAL_PAGE3_APPENDED")
	appendFrame(2, 0, 0xCAFEBABE, 0x12345678, "UNCOMMITTED_DIRTY_PAGE2_SHOULD_IGNORE")

	merged, txCount, err := ApplyWALFrames(rawKey, dbSalt, basePlain, wal.Bytes())
	if err != nil {
		t.Fatalf("ApplyWALFrames failed: %v", err)
	}
	if txCount != 1 || len(merged) != DefaultPageSize*3 {
		t.Fatalf("expected 1 committed tx & 3 pages, got tx=%d len=%d", txCount, len(merged))
	}
	if !bytes.Contains(merged[DefaultPageSize:DefaultPageSize*2], []byte("COMMITTED_WAL_PAGE2_NEW_MSG")) {
		t.Fatalf("expected committed page 2 WAL frame to overwrite base page 2")
	}
	if bytes.Contains(merged[DefaultPageSize:DefaultPageSize*2], []byte("UNCOMMITTED_DIRTY_PAGE2")) {
		t.Fatalf("uncommitted trailing WAL frame must not leak into snapshot")
	}
	if !bytes.Contains(merged[DefaultPageSize*2:DefaultPageSize*3], []byte("COMMITTED_WAL_PAGE3_APPENDED")) {
		t.Fatalf("expected committed page 3 WAL frame to grow database")
	}
}

func TestWeChatDatImageAutoXorUnmask(t *testing.T) {
	origPNG := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x11, 0x22, 0x33, 0x44, 0x55}
	const secretXor byte = 0xA7
	dat := make([]byte, len(origPNG))
	for i, b := range origPNG {
		dat[i] = b ^ secretXor
	}

	decoded, ext, key, ok := UnmaskDatImage(dat)
	if !ok || ext != ".png" || key != secretXor || !bytes.Equal(decoded, origPNG) {
		t.Fatalf("UnmaskDatImage failed: ok=%v ext=%s key=0x%x", ok, ext, key)
	}
}
