package xwechat

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/draw"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"amicite-protocol/internal/sqlcipher4"
)

// AccountStorageInfo describes a discovered WeChat 4.x account storage directory on Linux or macOS.
type AccountStorageInfo struct {
	Wxid          string
	HomeDir       string
	StorageDir    string
	LatestModTime time.Time
}

// ExternalAccountState summarizes the cached/decrypted state of an account managed via RegisterExternalAccount.
type ExternalAccountState struct {
	Wxid         string
	Nickname     string
	Alias        string
	Head         string
	HasKey       bool
	KeyRequired  bool
	LastSyncTime int64
	LastSyncSize int64
	LastSyncMsgs int64
}

func candidateXWeChatRelBases() []string {
	return []string{
		filepath.Join("Library", "Containers", "com.tencent.xinWeChat", "Data", "Documents", "app_data", "xwechat_files"),
		filepath.Join("Library", "Containers", "com.tencent.xinWeChat", "Data", "Documents", "xwechat_files"),
		filepath.Join("Documents", "app_data", "xwechat_files"),
		filepath.Join("Documents", "xwechat_files"),
		"xwechat_files",
		filepath.Join(".local", "share", "xwechat_files"),
	}
}

// LatestStorageModTime inspects contact/session/message `.db` and `.db-wal` files inside a WeChat 4.x
// `db_storage` folder and returns the most recent file modification timestamp.
func LatestStorageModTime(storageDir string) time.Time {
	var latest time.Time
	checkFile := func(p string) {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			if st.ModTime().After(latest) {
				latest = st.ModTime()
			}
		}
	}
	for _, rel := range []string{
		filepath.Join("contact", "contact.db"),
		filepath.Join("contact", "contact.db-wal"),
		filepath.Join("session", "session.db"),
		filepath.Join("session", "session.db-wal"),
	} {
		checkFile(filepath.Join(storageDir, rel))
	}
	if entries, err := os.ReadDir(filepath.Join(storageDir, "message")); err == nil {
		for _, ent := range entries {
			if ent.IsDir() {
				continue
			}
			name := ent.Name()
			if strings.HasSuffix(name, ".db") || strings.HasSuffix(name, ".db-wal") {
				checkFile(filepath.Join(storageDir, "message", name))
			}
		}
	}
	return latest
}

// DiscoverAccountStorages scans all known WeChat 4.x storage layouts (including macOS 4.1.13+ `app_data/xwechat_files`
// and 4.0.x `Documents/xwechat_files`) under `homeDir`, deduplicating by canonical `wxid` and keeping the
// storage directory with the newest `.db` / `.db-wal` modification timestamp.
func DiscoverAccountStorages(homeDir string, targetWxid string) []AccountStorageInfo {
	if strings.TrimSpace(homeDir) == "" {
		return nil
	}
	bestByWxid := make(map[string]AccountStorageInfo)
	for _, baseRel := range candidateXWeChatRelBases() {
		xfiles := filepath.Join(homeDir, baseRel)
		entries, err := os.ReadDir(xfiles)
		if err != nil {
			continue
		}
		for _, ent := range entries {
			if !ent.IsDir() {
				continue
			}
			wxid, ok := ExtractCanonicalWxidFromDirName(ent.Name())
			if !ok {
				continue
			}
			if targetWxid != "" && wxid != targetWxid {
				continue
			}
			storageDir := filepath.Join(xfiles, ent.Name(), "db_storage")
			contactDB := filepath.Join(storageDir, "contact", "contact.db")
			st, err := os.Stat(contactDB)
			if err != nil || st.Size() < sqlcipher4.DefaultPageSize {
				continue
			}
			mod := LatestStorageModTime(storageDir)
			if mod.IsZero() {
				mod = st.ModTime()
			}
			if prev, exists := bestByWxid[wxid]; !exists || mod.After(prev.LatestModTime) {
				bestByWxid[wxid] = AccountStorageInfo{
					Wxid:          wxid,
					HomeDir:       homeDir,
					StorageDir:    storageDir,
					LatestModTime: mod,
				}
			}
		}
	}

	out := make([]AccountStorageInfo, 0, len(bestByWxid))
	for _, info := range bestByWxid {
		out = append(out, info)
	}
	sort.Slice(out, func(i, j int) bool {
		if !out[i].LatestModTime.Equal(out[j].LatestModTime) {
			return out[i].LatestModTime.After(out[j].LatestModTime)
		}
		return out[i].Wxid < out[j].Wxid
	})
	return out
}

// HasRecentLoginAssetActivity checks `all_users/head_imgs` and `all_users/login` across both macOS and Linux
// WeChat 4.x layouts for avatar/login state files modified since `since`.
func HasRecentLoginAssetActivity(homeDir string, since time.Time) bool {
	for _, baseRel := range candidateXWeChatRelBases() {
		for _, sub := range []string{"head_imgs", "login"} {
			dir := filepath.Join(homeDir, baseRel, "all_users", sub)
			entries, err := os.ReadDir(dir)
			if err != nil {
				continue
			}
			for _, ent := range entries {
				if ent.IsDir() {
					continue
				}
				if info, err := ent.Info(); err == nil && info.ModTime().After(since.Add(-1*time.Second)) {
					return true
				}
			}
		}
	}
	return false
}

// RegisterExternalAccount binds an existing host-level WeChat 4.x home directory (e.g. macOS user `$HOME`)
// into `Host` so SQLCipher 4 + `-wal` decryption, profile enrichment, incremental sync, and key binding
// work identically without duplicating storage.
func (h *Host) RegisterExternalAccount(wxid, homeDir string) ExternalAccountState {
	wxid = strings.TrimSpace(wxid)
	homeDir = strings.TrimSpace(homeDir)
	if wxid == "" || homeDir == "" {
		return ExternalAccountState{Wxid: wxid}
	}

	passCached, rawCached, dbCached := h.loadCachedKeys(wxid)

	h.mu.Lock()
	slot := h.slotsByWxid[wxid]
	if slot == nil {
		slot = &accountSlot{
			SlotID:        "ext_" + wxid,
			HomeDir:       homeDir,
			BoundWxid:     wxid,
			Nickname:      wxid,
			CreatedAt:     time.Now(),
			Online:        true,
			PassphraseHex: passCached,
			RawKeyHex:     rawCached,
			DBKeys:        dbCached,
		}
		h.slotsByWxid[wxid] = slot
	} else {
		slot.HomeDir = homeDir
		slot.BoundWxid = wxid
		if slot.Nickname == "" {
			slot.Nickname = wxid
		}
		if slot.PassphraseHex == "" && passCached != "" {
			slot.PassphraseHex = passCached
		}
		if slot.RawKeyHex == "" && rawCached != "" {
			slot.RawKeyHex = rawCached
		}
		if slot.DBKeys == nil {
			slot.DBKeys = make(map[string]string)
		}
		for k, v := range dbCached {
			if slot.DBKeys[k] == "" {
				slot.DBKeys[k] = v
			}
		}
	}
	needEnrich := (slot.Nickname == "" || slot.Nickname == wxid) &&
		(slot.PassphraseHex != "" || slot.RawKeyHex != "" || len(slot.DBKeys) > 0)
	h.mu.Unlock()

	if needEnrich {
		h.enrichSlotProfileFromContacts(slot, wxid)
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	hasKey := slot.PassphraseHex != "" || slot.RawKeyHex != "" || len(slot.DBKeys) > 0
	nick := slot.Nickname
	if nick == "" {
		nick = wxid
	}
	return ExternalAccountState{
		Wxid:         wxid,
		Nickname:     nick,
		Alias:        slot.Alias,
		Head:         slot.Head,
		HasKey:       hasKey,
		KeyRequired:  slot.KeyRequired && !hasKey,
		LastSyncTime: slot.LastSyncTime,
		LastSyncSize: slot.LastSyncSize,
		LastSyncMsgs: slot.LastSyncMsgs,
	}
}

// RemoveAccountCacheOnly detaches an externally-hosted account and cleans ONLY Amicite's own key/decrypted cache
// inside `DataDir`, strictly preserving the user's real WeChat directory on disk.
func (h *Host) RemoveAccountCacheOnly(wxid string) {
	wxid = strings.TrimSpace(wxid)
	if wxid == "" {
		return
	}
	h.mu.Lock()
	delete(h.slotsByWxid, wxid)
	h.mu.Unlock()

	clean := filepath.Base(wxid)
	if clean != "" && clean != "." && clean != ".." {
		_ = os.Remove(filepath.Join(h.cfg.DataDir, "keys", clean+".json"))
		_ = os.RemoveAll(filepath.Join(h.cfg.DataDir, "decrypted", clean))
	}
}

// TrimStandaloneQRBounds finds the exact lossless bounding box of dark QR modules inside an
// already-isolated square QR code image without transition clipping, preserving 100% of all 4 outer finder bars.
func TrimStandaloneQRBounds(img *image.RGBA) (image.Rectangle, bool) {
	if img == nil {
		return image.Rectangle{}, false
	}
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 48 || h < 48 {
		return image.Rectangle{}, false
	}
	var hist [256]int
	total := w * h
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			c := img.RGBAAt(x, y)
			lum := (int(c.R)*299 + int(c.G)*587 + int(c.B)*114) / 1000
			hist[lum]++
		}
	}
	p10 := percentileFromHist(hist[:], total, 0.10)
	p90 := percentileFromHist(hist[:], total, 0.90)
	if p90-p10 < 50 {
		return image.Rectangle{}, false
	}
	thresh := (p10 + p90) / 2
	if thresh < 85 {
		thresh = 85
	} else if thresh > 205 {
		thresh = 205
	}

	pixelDark := func(x, y int) bool {
		c := img.RGBAAt(b.Min.X+x, b.Min.Y+y)
		lum := (int(c.R)*299 + int(c.G)*587 + int(c.B)*114) / 1000
		return lum <= thresh
	}

	minY, maxY := -1, -1
	for y := 0; y < h; y++ {
		cnt := 0
		for x := 0; x < w; x++ {
			if pixelDark(x, y) {
				cnt++
				if cnt >= 3 {
					minY = y
					break
				}
			}
		}
		if minY >= 0 {
			break
		}
	}
	for y := h - 1; y >= 0; y-- {
		cnt := 0
		for x := 0; x < w; x++ {
			if pixelDark(x, y) {
				cnt++
				if cnt >= 3 {
					maxY = y
					break
				}
			}
		}
		if maxY >= 0 {
			break
		}
	}

	minX, maxX := -1, -1
	for x := 0; x < w; x++ {
		cnt := 0
		for y := 0; y < h; y++ {
			if pixelDark(x, y) {
				cnt++
				if cnt >= 3 {
					minX = x
					break
				}
			}
		}
		if minX >= 0 {
			break
		}
	}
	for x := w - 1; x >= 0; x-- {
		cnt := 0
		for y := 0; y < h; y++ {
			if pixelDark(x, y) {
				cnt++
				if cnt >= 3 {
					maxX = x
					break
				}
			}
		}
		if maxX >= 0 {
			break
		}
	}

	if minX < 0 || minY < 0 || maxX <= minX || maxY <= minY {
		return image.Rectangle{}, false
	}
	return image.Rect(b.Min.X+minX, b.Min.Y+minY, b.Min.X+maxX+1, b.Min.Y+maxY+1), true
}

func isoQuietZonePad(matrixWidth int) int {
	pad := matrixWidth / 9 // ~4 QR modules on a Version 5 (37x37) QR code
	if pad < 16 {
		pad = 16
	}
	return pad
}

// ExtractCrispQRDataURI locates a QR code inside an arbitrary window capture image and binarizes/upscales it
// into a crisp pure-black-on-white `data:image/png;base64,...` data URI with a full 4-module white quiet zone.
func ExtractCrispQRDataURI(src image.Image) (string, bool) {
	if src == nil {
		return "", false
	}
	b := src.Bounds()
	if b.Dx() < 72 || b.Dy() < 72 {
		return "", false
	}
	rgba := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(rgba, rgba.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(rgba, rgba.Bounds(), src, b.Min, draw.Over)

	qrBounds, found := FindQRCodeBounds(rgba)
	if !found {
		return "", false
	}
	cropped := cropSubImage(rgba, qrBounds)
	cw := cropped.Bounds().Dx()
	scale := 2
	if cw >= 280 {
		scale = 1
	}
	sharp := EnhanceQRImage(cropped, isoQuietZonePad(cw), scale)
	var buf bytes.Buffer
	if err := png.Encode(&buf, sharp); err != nil {
		return "", false
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes()), true
}

// EnhanceQRDataURI decodes any PNG/JPEG QR code (`data:image/...;base64,...` or raw base64)
// and binarizes + nearest-neighbor upscales it into a razor-sharp pure-#000000 on pure-#FFFFFF PNG data URI
// with 100% lossless outer finder patterns and an ISO-standard 4-module white quiet zone.
// Non-image strings (such as unit-test tokens) are returned unchanged.
func EnhanceQRDataURI(rawQR string) string {
	trimmed := strings.TrimSpace(rawQR)
	if len(trimmed) < 64 {
		return rawQR
	}
	b64Payload := trimmed
	if strings.HasPrefix(trimmed, "data:image/") {
		idx := strings.Index(trimmed, ";base64,")
		if idx < 0 {
			return rawQR
		}
		b64Payload = trimmed[idx+len(";base64,"):]
	}
	rawBytes, err := base64.StdEncoding.DecodeString(b64Payload)
	if err != nil || len(rawBytes) < 64 {
		return rawQR
	}
	var decoded image.Image
	if bytes.HasPrefix(rawBytes, pngHeaderSig) {
		decoded, err = png.Decode(bytes.NewReader(rawBytes))
	} else if bytes.HasPrefix(rawBytes, jpgHeaderSig) {
		decoded, err = jpeg.Decode(bytes.NewReader(rawBytes))
	} else {
		decoded, _, err = image.Decode(bytes.NewReader(rawBytes))
	}
	if err != nil || decoded == nil {
		return rawQR
	}
	b := decoded.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 48 || h < 48 {
		return rawQR
	}

	rgba := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(rgba, rgba.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(rgba, rgba.Bounds(), decoded, b.Min, draw.Over)

	// Standalone square QR code image (e.g. returned directly by protocol /api/wx/login):
	// use lossless dark-pixel bounding box so zero outer finder rows/cols are ever clipped.
	if float64(w) >= float64(h)*0.80 && float64(w) <= float64(h)*1.25 {
		cropped := rgba
		if tight, ok := TrimStandaloneQRBounds(rgba); ok {
			cropped = cropSubImage(rgba, tight)
		}
		cw := cropped.Bounds().Dx()
		scale := 2
		if cw >= 280 {
			scale = 1
		}
		sharp := EnhanceQRImage(cropped, isoQuietZonePad(cw), scale)
		var outBuf bytes.Buffer
		if png.Encode(&outBuf, sharp) != nil {
			return rawQR
		}
		return "data:image/png;base64," + base64.StdEncoding.EncodeToString(outBuf.Bytes())
	}

	// Non-square window capture fallback: locate embedded QR region via FindQRCodeBounds.
	if crispURI, ok := ExtractCrispQRDataURI(decoded); ok {
		return crispURI
	}
	return rawQR
}
