package xwechat

import (
	"bytes"
	"crypto/aes"
	"crypto/md5"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"html"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/klauspost/compress/zstd"

	"amicite-protocol/internal/signer"
	"amicite-protocol/internal/sqlcipher4"
	"amicite-protocol/internal/sqlite3read"
)

var (
	zstdDecOnce sync.Once
	zstdDecInst *zstd.Decoder

	v1DatMagic = []byte{0x07, 0x08, 'V', '1', 0x08, 0x07}
	v2DatMagic = []byte{0x07, 0x08, 'V', '2', 0x08, 0x07}
	v1AESKey   = []byte("cfcd208495d565ef")

	reMD5Hex32   = regexp.MustCompile(`(?i)[0-9a-f]{32}`)
)

func getZstdDecoder() *zstd.Decoder {
	zstdDecOnce.Do(func() {
		dec, err := zstd.NewReader(nil,
			zstd.WithDecoderConcurrency(1),
			zstd.WithDecoderMaxMemory(32<<20),
		)
		if err == nil {
			zstdDecInst = dec
		}
	})
	return zstdDecInst
}

// decodeMessageContent transparently decompresses WeChat 4.x Zstd-compressed BLOBs
// (magic 28 B5 2F FD, WCDB_CT_message_content=4) into UTF-8 text/XML.
func decodeMessageContent(v any) string {
	raw := sqlite3read.AsBytes(v)
	if len(raw) >= 4 && raw[0] == 0x28 && raw[1] == 0xB5 && raw[2] == 0x2F && raw[3] == 0xFD {
		if dec := getZstdDecoder(); dec != nil {
			if plain, err := dec.DecodeAll(raw, nil); err == nil {
				return string(plain)
			}
		}
	}
	return sqlite3read.AsString(v)
}

func extractXMLAttr(xmlStr, attr string) string {
	if xmlStr == "" {
		return ""
	}
	re := regexp.MustCompile(`(?i)\b` + regexp.QuoteMeta(attr) + `\s*=\s*"([^"]*)"`)
	if m := re.FindStringSubmatch(xmlStr); len(m) == 2 {
		return html.UnescapeString(strings.TrimSpace(m[1]))
	}
	return ""
}

func extractXMLTag(xmlStr, tag string) string {
	if xmlStr == "" {
		return ""
	}
	re := regexp.MustCompile(`(?is)<` + regexp.QuoteMeta(tag) + `(?:\s[^>]*)?>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</` + regexp.QuoteMeta(tag) + `>`)
	if m := re.FindStringSubmatch(xmlStr); len(m) == 2 {
		return html.UnescapeString(strings.TrimSpace(m[1]))
	}
	return ""
}

func parsePositiveInt(s string) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

func sniffImageMIME(b []byte) string {
	if len(b) >= 3 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF {
		return "image/jpeg"
	}
	if len(b) >= 8 && b[0] == 0x89 && b[1] == 'P' && b[2] == 'N' && b[3] == 'G' && b[4] == 0x0D && b[5] == 0x0A && b[6] == 0x1A && b[7] == 0x0A {
		return "image/png"
	}
	if len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP" {
		return "image/webp"
	}
	if len(b) >= 4 && string(b[:4]) == "GIF8" {
		return "image/gif"
	}
	if len(b) >= 2 && b[0] == 'B' && b[1] == 'M' {
		return "image/bmp"
	}
	return ""
}

func detectJPEGXorTailKey(tail []byte) byte {
	n := len(tail)
	if n < 2 {
		return 0
	}
	if k := tail[n-2] ^ 0xFF; k == (tail[n-1] ^ 0xD9) {
		return k
	}
	if n >= 26 {
		if k := tail[n-26] ^ 0xFF; k == (tail[n-25] ^ 0xD9) {
			return k
		}
	}
	return 0
}

// extractHEVCFromWXGF locates the Annex-B HEVC VPS/stream inside WeChat's proprietary wxgf container.
func extractHEVCFromWXGF(wxgf []byte) []byte {
	if idx := bytes.Index(wxgf, []byte{0x00, 0x00, 0x00, 0x01, 0x40}); idx >= 0 {
		return wxgf[idx:]
	}
	if idx := bytes.Index(wxgf, []byte{0x00, 0x00, 0x00, 0x01, 0x42}); idx >= 0 {
		return wxgf[idx:]
	}
	return nil
}

// transcodeWXGFToJPEG converts a WeChat wxgf (HEVC) image to standard JPEG via ffmpeg,
// caching the converted bytes under cacheDir so each HD image is decoded at most once.
func transcodeWXGFToJPEG(wxgf []byte, cacheDir string) ([]byte, error) {
	sum := sha256.Sum256(wxgf)
	keyHex := hex.EncodeToString(sum[:16])
	var cachePath string
	if cacheDir != "" {
		cachePath = filepath.Join(cacheDir, keyHex+".jpg")
		if cached, err := os.ReadFile(cachePath); err == nil && len(cached) > 100 && sniffImageMIME(cached) == "image/jpeg" {
			return cached, nil
		}
	}
	hevc := extractHEVCFromWXGF(wxgf)
	if len(hevc) < 16 {
		return nil, errors.New("no HEVC Annex-B stream found in wxgf")
	}
	cmd := exec.Command("ffmpeg",
		"-hide_banner", "-loglevel", "error",
		"-f", "hevc", "-i", "pipe:0",
		"-frames:v", "1",
		"-f", "image2", "-vcodec", "mjpeg", "-q:v", "3",
		"pipe:1",
	)
	cmd.Stdin = bytes.NewReader(hevc)
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("ffmpeg wxgf decode failed: %w (%s)", err, strings.TrimSpace(errBuf.String()))
	}
	jpg := outBuf.Bytes()
	if sniffImageMIME(jpg) != "image/jpeg" {
		return nil, errors.New("ffmpeg produced non-JPEG output")
	}
	if cachePath != "" {
		_ = os.MkdirAll(cacheDir, 0o755)
		tmp := cachePath + ".tmp"
		if os.WriteFile(tmp, jpg, 0o644) == nil {
			_ = os.Rename(tmp, cachePath)
		}
	}
	return jpg, nil
}

// DecodeWeChatDat decrypts WeChat 4.x V2 (07 08 V2 08 07), V1 (07 08 V1 08 07),
// legacy 1-byte XOR .dat files, or plaintext images into standard image bytes.
func DecodeWeChatDat(data []byte, aesKey16 []byte, xorKey byte) ([]byte, string, error) {
	if len(data) < 4 {
		return nil, "", errors.New("empty dat file")
	}
	if mime := sniffImageMIME(data); mime != "" {
		return data, mime, nil
	}

	isV2 := len(data) >= 15 && bytes.Equal(data[:6], v2DatMagic)
	isV1 := len(data) >= 15 && bytes.Equal(data[:6], v1DatMagic)
	if isV2 || isV1 {
		key := v1AESKey
		if isV2 {
			if len(aesKey16) != 16 {
				return nil, "", errors.New("missing 16-byte V2 image AES key")
			}
			key = aesKey16
		}
		aesSize := int(binary.LittleEndian.Uint32(data[6:10]))
		xorSize := int(binary.LittleEndian.Uint32(data[10:14]))

		alignedAES := 0
		if aesSize > 0 {
			alignedAES = (aesSize &^ 0xF) + 0x10
		}
		if 15+alignedAES > len(data) {
			return nil, "", fmt.Errorf("invalid V1/V2 dat header: aes=%d aligned=%d total=%d", aesSize, alignedAES, len(data))
		}

		var aesPart []byte
		if alignedAES > 0 {
			block, err := aes.NewCipher(key)
			if err != nil {
				return nil, "", err
			}
			dec := make([]byte, alignedAES)
			for off := 0; off < alignedAES; off += aes.BlockSize {
				block.Decrypt(dec[off:off+aes.BlockSize], data[15+off:15+off+aes.BlockSize])
			}
			pad := int(dec[len(dec)-1])
			if pad >= 1 && pad <= aes.BlockSize {
				validPad := true
				for i := len(dec) - pad; i < len(dec); i++ {
					if int(dec[i]) != pad {
						validPad = false
						break
					}
				}
				if validPad {
					aesPart = dec[:len(dec)-pad]
				}
			}
			if aesPart == nil {
				if aesSize <= len(dec) {
					aesPart = dec[:aesSize]
				} else {
					aesPart = dec
				}
			}
		}

		midStart := 15 + alignedAES
		midEnd := len(data) - xorSize
		if midEnd < midStart {
			midEnd = midStart
		}
		if midEnd > len(data) {
			midEnd = len(data)
		}
		midPart := data[midStart:midEnd]

		var xorPart []byte
		if midEnd < len(data) {
			rawTail := data[midEnd:]
			xk := xorKey
			if xk == 0 {
				xk = detectJPEGXorTailKey(rawTail)
			}
			xorPart = make([]byte, len(rawTail))
			for i, b := range rawTail {
				xorPart[i] = b ^ xk
			}
		}

		out := make([]byte, 0, len(aesPart)+len(midPart)+len(xorPart))
		out = append(out, aesPart...)
		out = append(out, midPart...)
		out = append(out, xorPart...)

		if len(out) >= 4 && string(out[:4]) == "wxgf" {
			return out, "image/wxgf", nil
		}
		mime := sniffImageMIME(out)
		if mime == "" {
			mime = "application/octet-stream"
		}
		return out, mime, nil
	}

	plain, ext, _, ok := sqlcipher4.UnmaskDatImage(data)
	if !ok {
		return nil, "", errors.New("unsupported dat image format")
	}
	mime := sniffImageMIME(plain)
	if mime == "" {
		switch ext {
		case ".jpg":
			mime = "image/jpeg"
		case ".png":
			mime = "image/png"
		case ".gif":
			mime = "image/gif"
		case ".webp":
			mime = "image/webp"
		default:
			mime = "application/octet-stream"
		}
	}
	return plain, mime, nil
}

// listAccountRoots returns all <slot>/xwechat_files/<wxid>* directories for this account,
// placing the active slot first and remaining slots in descending mtime order.
func (h *Host) listAccountRoots(wxid string, activeStorageDir string) []string {
	var roots []string
	seen := make(map[string]struct{})
	add := func(dir string) {
		if dir == "" {
			return
		}
		clean := filepath.Clean(dir)
		if _, ok := seen[clean]; ok {
			return
		}
		if fi, err := os.Stat(clean); err == nil && fi.IsDir() {
			seen[clean] = struct{}{}
			roots = append(roots, clean)
		}
	}
	if activeStorageDir != "" {
		add(filepath.Dir(activeStorageDir))
	}
	slotsDir := filepath.Join(h.cfg.DataDir, "slots")
	entries, err := os.ReadDir(slotsDir)
	if err != nil {
		return roots
	}
	type scoredRoot struct {
		dir   string
		mtime int64
	}
	var extras []scoredRoot
	for _, ent := range entries {
		if !ent.IsDir() || !strings.HasPrefix(ent.Name(), "slot_") {
			continue
		}
		_, stDir := findAccountStorageDir(filepath.Join(slotsDir, ent.Name()), wxid)
		if stDir == "" {
			continue
		}
		root := filepath.Clean(filepath.Dir(stDir))
		if _, ok := seen[root]; ok {
			continue
		}
		var mt int64
		if fi, err := os.Stat(stDir); err == nil {
			mt = fi.ModTime().UnixNano()
		}
		extras = append(extras, scoredRoot{dir: root, mtime: mt})
	}
	sort.Slice(extras, func(i, j int) bool {
		if extras[i].mtime != extras[j].mtime {
			return extras[i].mtime > extras[j].mtime
		}
		return extras[i].dir > extras[j].dir
	})
	for _, e := range extras {
		add(e.dir)
	}
	return roots
}

type voiceIDSetEntry struct {
	stamp string
	ids   map[string]struct{}
}

var (
	voiceCacheMu sync.Mutex
	voiceIDCache = make(map[string]*voiceIDSetEntry)
)

func listMediaShardRelPaths(storageDir string) []string {
	msgDir := filepath.Join(storageDir, "message")
	entries, err := os.ReadDir(msgDir)
	if err != nil {
		return nil
	}
	var rels []string
	for _, ent := range entries {
		if ent.IsDir() {
			continue
		}
		name := ent.Name()
		if strings.HasPrefix(name, "media_") && strings.HasSuffix(name, ".db") {
			rels = append(rels, "message/"+name)
		}
	}
	sort.Strings(rels)
	return rels
}

func computeMediaStamp(storageDir string, rels []string) string {
	var b strings.Builder
	for _, rel := range rels {
		p := filepath.Join(storageDir, filepath.FromSlash(rel))
		if fi, err := os.Stat(p); err == nil {
			fmt.Fprintf(&b, "%s:%d:%d;", rel, fi.Size(), fi.ModTime().UnixNano())
		}
		if fi, err := os.Stat(p + "-wal"); err == nil {
			fmt.Fprintf(&b, "%s-wal:%d:%d;", rel, fi.Size(), fi.ModTime().UnixNano())
		}
	}
	return b.String()
}

// loadVoiceIDSet indexes only svr_id / local_id keys (zero audio BLOB copies in RAM).
func (h *Host) loadVoiceIDSet(slot *accountSlot, wxid, storageDir string) map[string]struct{} {
	rels := listMediaShardRelPaths(storageDir)
	if len(rels) == 0 {
		return nil
	}
	stamp := storageDir + "|" + computeMediaStamp(storageDir, rels)

	voiceCacheMu.Lock()
	if ent := voiceIDCache[wxid]; ent != nil && ent.stamp == stamp {
		out := ent.ids
		voiceCacheMu.Unlock()
		return out
	}
	voiceCacheMu.Unlock()

	ids := make(map[string]struct{})
	for _, rel := range rels {
		db, _, err := h.openAccountSQLiteDB(slot, wxid, storageDir, rel)
		if err != nil || !db.HasTable("VoiceInfo") {
			continue
		}
		_ = db.ScanTable("VoiceInfo", func(_ int64, row sqlite3read.Row) bool {
			if len(sqlite3read.AsBytes(row["voice_data"])) == 0 {
				return true
			}
			if svrID := sqlite3read.AsInt64(row["svr_id"]); svrID != 0 {
				ids[strconv.FormatInt(svrID, 10)] = struct{}{}
			}
			if localID := sqlite3read.AsInt64(row["local_id"]); localID != 0 {
				ids["local_"+strconv.FormatInt(localID, 10)] = struct{}{}
			}
			return true
		})
	}

	voiceCacheMu.Lock()
	voiceIDCache[wxid] = &voiceIDSetEntry{stamp: stamp, ids: ids}
	voiceCacheMu.Unlock()
	return ids
}

func extractCandidateMD5s(packedInfo []byte, xmlContent string) []string {
	seen := make(map[string]struct{})
	var out []string
	add := func(s string) {
		s = strings.ToLower(strings.TrimSpace(s))
		if len(s) != 32 {
			return
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	if len(packedInfo) > 0 {
		for _, m := range reMD5Hex32.FindAll(packedInfo, 4) {
			add(string(m))
		}
	}
	if xmlContent != "" {
		for _, attr := range []string{"md5", "originsourcemd5", "cdnthumbmd5"} {
			if v := extractXMLAttr(xmlContent, attr); v != "" {
				add(v)
			}
		}
	}
	return out
}

func listMonthDirs(parentDir string, preferredMonth string) []string {
	var months []string
	seen := make(map[string]struct{})
	if preferredMonth != "" {
		if fi, err := os.Stat(filepath.Join(parentDir, preferredMonth)); err == nil && fi.IsDir() {
			months = append(months, preferredMonth)
			seen[preferredMonth] = struct{}{}
		}
	}
	entries, err := os.ReadDir(parentDir)
	if err != nil {
		return months
	}
	var rest []string
	for _, ent := range entries {
		if !ent.IsDir() {
			continue
		}
		name := ent.Name()
		if _, ok := seen[name]; ok {
			continue
		}
		rest = append(rest, name)
	}
	sort.Sort(sort.Reverse(sort.StringSlice(rest)))
	months = append(months, rest...)
	return months
}

func resolveImageMediaURLs(wxid string, accountRoots []string, talker string, createTime int64, md5s []string) (mediaURL, thumbURL string) {
	if len(accountRoots) == 0 || len(md5s) == 0 {
		return "", ""
	}
	sum := md5.Sum([]byte(talker))
	talkerMD5 := hex.EncodeToString(sum[:])
	prefMonth := ""
	if createTime > 0 {
		prefMonth = time.Unix(createTime, 0).Format("2006-01")
	}

	var bestFullURL, bestThumbURL string
	for _, m := range md5s {
		for _, root := range accountRoots {
			attachTalkerDir := filepath.Join(root, "msg", "attach", talkerMD5)
			for _, month := range listMonthDirs(attachTalkerDir, prefMonth) {
				imgDir := filepath.Join(attachTalkerDir, month, "Img")
				if bestFullURL == "" {
					for _, cand := range []string{m, m + "_h", m + "_b"} {
						if fi, err := os.Stat(filepath.Join(imgDir, cand+".dat")); err == nil && !fi.IsDir() {
							bestFullURL = fmt.Sprintf("/WeChatFiles/%s/xwechat/img/%s/%s/%s.jpg", wxid, talkerMD5, month, cand)
							break
						}
					}
				}
				if bestThumbURL == "" {
					if fi, err := os.Stat(filepath.Join(imgDir, m+"_t.dat")); err == nil && !fi.IsDir() {
						bestThumbURL = fmt.Sprintf("/WeChatFiles/%s/xwechat/img/%s/%s/%s_t.jpg", wxid, talkerMD5, month, m)
					}
				}
				if bestFullURL != "" && bestThumbURL != "" {
					return bestFullURL, bestThumbURL
				}
			}
		}
	}
	if bestFullURL != "" {
		if bestThumbURL == "" {
			bestThumbURL = bestFullURL
		}
		return bestFullURL, bestThumbURL
	}
	if bestThumbURL != "" {
		return bestThumbURL, bestThumbURL
	}
	return "", ""
}

func resolveVideoMediaURLs(wxid string, accountRoots []string, createTime int64, md5s []string) (mediaURL, thumbURL string) {
	if len(accountRoots) == 0 || len(md5s) == 0 {
		return "", ""
	}
	prefMonth := ""
	if createTime > 0 {
		prefMonth = time.Unix(createTime, 0).Format("2006-01")
	}
	for _, m := range md5s {
		for _, root := range accountRoots {
			vidRoot := filepath.Join(root, "msg", "video")
			for _, month := range listMonthDirs(vidRoot, prefMonth) {
				dir := filepath.Join(vidRoot, month)
				if mediaURL == "" {
					if fi, err := os.Stat(filepath.Join(dir, m+".mp4")); err == nil && !fi.IsDir() {
						mediaURL = fmt.Sprintf("/WeChatFiles/%s/xwechat/video/%s/%s.mp4", wxid, month, m)
					}
				}
				if thumbURL == "" {
					if fi, err := os.Stat(filepath.Join(dir, m+"_thumb.jpg")); err == nil && !fi.IsDir() {
						thumbURL = fmt.Sprintf("/WeChatFiles/%s/xwechat/video/%s/%s_thumb.jpg", wxid, month, m)
					}
				}
				if mediaURL != "" && thumbURL != "" {
					return mediaURL, thumbURL
				}
			}
		}
	}
	return mediaURL, thumbURL
}

func resolveAttachFileURL(wxid string, accountRoots []string, createTime int64, title string) string {
	if len(accountRoots) == 0 || title == "" || strings.ContainsAny(title, `/\`) {
		return ""
	}
	prefMonth := ""
	if createTime > 0 {
		prefMonth = time.Unix(createTime, 0).Format("2006-01")
	}
	for _, root := range accountRoots {
		fileRoot := filepath.Join(root, "msg", "file")
		for _, month := range listMonthDirs(fileRoot, prefMonth) {
			p := filepath.Join(fileRoot, month, title)
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				return fmt.Sprintf("/WeChatFiles/%s/xwechat/file/%s/%s", wxid, month, url.PathEscape(title))
			}
		}
	}
	return ""
}

// enrichArchiveMessage normalizes raw WeChat 4.x XML content and attaches resolved media/meta fields

// attachMediaMetadata resolves local media URLs (V2/V1/legacy .dat & WXGF images,
// SILK voice from media_*.db, MP4 video & thumbnails, and attachments) for WeChat 4.x messages.
func attachMediaMetadata(msg *signer.ArchiveMessage, wxid string, accountRoots []string, voiceIndex map[string]struct{}, svrID, localID int64, packedInfo []byte) {
	xmlContent := msg.Content
	switch msg.MsgType {
	case 3:
		md5s := extractCandidateMD5s(packedInfo, xmlContent)
		msg.MediaURL, msg.ThumbURL = resolveImageMediaURLs(wxid, accountRoots, msg.Session, msg.CreateTime, md5s)
		w := parsePositiveInt(extractXMLAttr(xmlContent, "cdnmidwidth"))
		h := parsePositiveInt(extractXMLAttr(xmlContent, "cdnmidheight"))
		if w == 0 || h == 0 {
			w = parsePositiveInt(extractXMLAttr(xmlContent, "cdnthumbwidth"))
			h = parsePositiveInt(extractXMLAttr(xmlContent, "cdnthumbheight"))
		}
		msg.MediaWidth = w
		msg.MediaHeight = h
		msg.Content = "[图片]"

	case 34:
		if ms := parsePositiveInt(extractXMLAttr(xmlContent, "voicelength")); ms > 0 {
			sec := int(math.Round(float64(ms) / 1000.0))
			if sec < 1 {
				sec = 1
			}
			msg.Duration = sec
		}
		if svrID != 0 {
			if _, ok := voiceIndex[strconv.FormatInt(svrID, 10)]; ok {
				u := fmt.Sprintf("/WeChatFiles/%s/xwechat/voice/%d.silk", wxid, svrID)
				msg.MediaURL = u
				msg.VoiceSrc = u
			}
		} else if _, ok := voiceIndex["local_"+strconv.FormatInt(localID, 10)]; ok {
			u := fmt.Sprintf("/WeChatFiles/%s/xwechat/voice/local_%d.silk", wxid, localID)
			msg.MediaURL = u
			msg.VoiceSrc = u
		}
		msg.Content = "[语音]"

	case 43:
		md5s := extractCandidateMD5s(packedInfo, xmlContent)
		msg.MediaURL, msg.ThumbURL = resolveVideoMediaURLs(wxid, accountRoots, msg.CreateTime, md5s)
		if sec := parsePositiveInt(extractXMLAttr(xmlContent, "playlength")); sec > 0 {
			msg.Duration = sec
		}
		msg.MediaWidth = parsePositiveInt(extractXMLAttr(xmlContent, "cdnthumbwidth"))
		msg.MediaHeight = parsePositiveInt(extractXMLAttr(xmlContent, "cdnthumbheight"))
		msg.Content = "[视频]"

	case 49:
		if parsePositiveInt(extractXMLTag(xmlContent, "type")) == 6 {
			title := extractXMLTag(xmlContent, "title")
			msg.MediaURL = resolveAttachFileURL(wxid, accountRoots, msg.CreateTime, title)
		}
	}
}

func isSafePathSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	if strings.ContainsAny(seg, `/\:`+"\x00") {
		return false
	}
	return true
}

func (h *Host) ResolveVoice(wxid, msgID string) ([]byte, string, error) {
	slot, storageDir := h.lookupSlotAndStorage(wxid)
	roots := h.listAccountRoots(wxid, storageDir)
	if len(roots) == 0 {
		return nil, "", os.ErrNotExist
	}
	id := strings.TrimSpace(msgID)
	id = strings.TrimSuffix(id, ".silk")
	id = strings.TrimSuffix(id, ".aud")
	if id == "" {
		return nil, "", os.ErrNotExist
	}
	isLocal := strings.HasPrefix(id, "local_")
	numStr := strings.TrimPrefix(id, "local_")
	targetNum, err := strconv.ParseInt(numStr, 10, 64)
	if err != nil || targetNum == 0 {
		return nil, "", os.ErrNotExist
	}

	for _, root := range roots {
		stDir := filepath.Join(root, "db_storage")
		for _, rel := range listMediaShardRelPaths(stDir) {
			db, _, err := h.openAccountSQLiteDB(slot, wxid, stDir, rel)
			if err != nil || !db.HasTable("VoiceInfo") {
				continue
			}
			var found []byte
			_ = db.ScanTable("VoiceInfo", func(_ int64, row sqlite3read.Row) bool {
				match := false
				if isLocal {
					match = sqlite3read.AsInt64(row["local_id"]) == targetNum
				} else {
					match = sqlite3read.AsInt64(row["svr_id"]) == targetNum || sqlite3read.AsInt64(row["local_id"]) == targetNum
				}
				if match {
					if vd := sqlite3read.AsBytes(row["voice_data"]); len(vd) > 0 {
						found = make([]byte, len(vd))
						copy(found, vd)
						return false
					}
				}
				return true
			})
			if len(found) > 0 {
				return found, "audio/silk", nil
			}
		}
	}
	return nil, "", os.ErrNotExist
}

func (h *Host) ResolveMedia(wxid, relPath string) ([]byte, string, error) {
	_, storageDir := h.lookupSlotAndStorage(wxid)
	roots := h.listAccountRoots(wxid, storageDir)
	if len(roots) == 0 {
		return nil, "", os.ErrNotExist
	}
	cleaned := strings.TrimPrefix(strings.TrimSpace(relPath), "/")
	parts := strings.Split(cleaned, "/")
	if len(parts) < 3 || parts[0] != "xwechat" {
		return nil, "", os.ErrNotExist
	}
	for _, seg := range parts {
		if !isSafePathSegment(seg) {
			return nil, "", errors.New("invalid path segment")
		}
	}

	switch parts[1] {
	case "voice":
		if len(parts) != 3 {
			return nil, "", os.ErrNotExist
		}
		return h.ResolveVoice(wxid, parts[2])

	case "img":
		if len(parts) != 5 {
			return nil, "", os.ErrNotExist
		}
		talkerMD5, month, name := parts[2], parts[3], parts[4]
		stem := name
		for _, ext := range []string{".jpg", ".jpeg", ".png", ".webp", ".gif", ".dat"} {
			if strings.HasSuffix(strings.ToLower(stem), ext) {
				stem = stem[:len(stem)-len(ext)]
				break
			}
		}
		var target string
		for _, root := range roots {
			imgDir := filepath.Join(root, "msg", "attach", talkerMD5, month, "Img")
			for _, cand := range []string{stem + ".dat", name} {
				p := filepath.Join(imgDir, cand)
				if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
					target = p
					break
				}
			}
			if target != "" {
				break
			}
		}
		if target == "" {
			return nil, "", os.ErrNotExist
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			return nil, "", err
		}
		aesKey, xorKey := h.loadCachedImgKeys(wxid)
		plain, mime, err := DecodeWeChatDat(raw, aesKey, xorKey)
		if err != nil {
			return nil, "", err
		}
		if mime == "image/wxgf" {
			cacheDir := filepath.Join(h.cfg.DataDir, "media_cache", filepath.Base(wxid))
			if jpg, err := transcodeWXGFToJPEG(plain, cacheDir); err == nil {
				return jpg, "image/jpeg", nil
			}
			if !strings.HasSuffix(stem, "_t") {
				baseStem := strings.TrimSuffix(strings.TrimSuffix(stem, "_h"), "_b")
				for _, root := range roots {
					tp := filepath.Join(root, "msg", "attach", talkerMD5, month, "Img", baseStem+"_t.dat")
					if traw, err := os.ReadFile(tp); err == nil {
						if tplain, tmime, err := DecodeWeChatDat(traw, aesKey, xorKey); err == nil && tmime != "image/wxgf" {
							return tplain, tmime, nil
						}
					}
				}
			}
			return nil, "", errors.New("wxgf decode failed")
		}
		return plain, mime, nil

	case "video":
		if len(parts) != 4 {
			return nil, "", os.ErrNotExist
		}
		var target string
		for _, root := range roots {
			p := filepath.Join(root, "msg", "video", parts[2], parts[3])
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				target = p
				break
			}
		}
		if target == "" {
			return nil, "", os.ErrNotExist
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			return nil, "", err
		}
		ct := "application/octet-stream"
		lower := strings.ToLower(parts[3])
		if strings.HasSuffix(lower, ".mp4") {
			ct = "video/mp4"
		} else if strings.HasSuffix(lower, ".jpg") || strings.HasSuffix(lower, ".jpeg") {
			ct = "image/jpeg"
		} else if m := sniffImageMIME(raw); m != "" {
			ct = m
		}
		return raw, ct, nil

	case "file":
		if len(parts) != 4 {
			return nil, "", os.ErrNotExist
		}
		decodedName, err := url.PathUnescape(parts[3])
		if err != nil || !isSafePathSegment(decodedName) {
			return nil, "", errors.New("invalid file name")
		}
		var target string
		for _, root := range roots {
			p := filepath.Join(root, "msg", "file", parts[2], decodedName)
			if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
				target = p
				break
			}
		}
		if target == "" {
			return nil, "", os.ErrNotExist
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			return nil, "", err
		}
		return raw, "application/octet-stream", nil

	default:
		return nil, "", os.ErrNotExist
	}
}
