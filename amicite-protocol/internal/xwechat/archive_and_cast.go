package xwechat

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"time"

	"amicite-protocol/internal/signer"
	"amicite-protocol/internal/sqlcipher4"
	"amicite-protocol/internal/sqlite3read"
)

type contactProfile struct {
	Wxid        string
	Nickname    string
	Remark      string
	Alias       string
	Head        string
	ContactType int
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func (h *Host) lookupSlotAndStorage(wxid string) (*accountSlot, string) {
	h.mu.Lock()
	slot := h.slotsByWxid[wxid]
	h.mu.Unlock()
	if slot == nil || slot.HomeDir == "" {
		return nil, ""
	}
	_, storageDir := findAccountStorageDir(slot.HomeDir, wxid)
	return slot, storageDir
}

func (h *Host) candidateKeysForDB(slot *accountSlot, wxid string, relPath string, dbSalt []byte) ([][]byte, bool) {
	var hexList []string
	var passHexList []string

	h.mu.Lock()
	if slot != nil {
		if slot.DBKeys != nil && slot.DBKeys[relPath] != "" {
			hexList = append(hexList, slot.DBKeys[relPath])
		}
		if slot.RawKeyHex != "" {
			hexList = append(hexList, slot.RawKeyHex)
		}
		for _, v := range slot.DBKeys {
			hexList = append(hexList, v)
		}
		if slot.PassphraseHex != "" {
			passHexList = append(passHexList, slot.PassphraseHex)
		}
	}
	h.mu.Unlock()

	passCached, rawCached, dbCached := h.loadCachedKeys(wxid)
	if dbCached[relPath] != "" {
		hexList = append(hexList, dbCached[relPath])
	}
	if rawCached != "" {
		hexList = append(hexList, rawCached)
	}
	for _, v := range dbCached {
		hexList = append(hexList, v)
	}
	if passCached != "" {
		passHexList = append(passHexList, passCached)
	}

	seen := make(map[string]bool)
	var keys [][]byte
	for _, kh := range hexList {
		kh = strings.ToLower(strings.TrimSpace(kh))
		if len(kh) != sqlcipher4.KeySize*2 || seen[kh] {
			continue
		}
		seen[kh] = true
		if b, err := hex.DecodeString(kh); err == nil && len(b) == sqlcipher4.KeySize {
			keys = append(keys, b)
		}
	}

	derivedFromPass := false
	if len(dbSalt) == sqlcipher4.SaltSize {
		seenPass := make(map[string]bool)
		for _, ph := range passHexList {
			ph = strings.ToLower(strings.TrimSpace(ph))
			if len(ph) != sqlcipher4.KeySize*2 || seenPass[ph] {
				continue
			}
			seenPass[ph] = true
			if passBytes, err := hex.DecodeString(ph); err == nil && len(passBytes) == sqlcipher4.KeySize {
				derived := sqlcipher4.DeriveRawKeyFromPassphrase(passBytes, dbSalt)
				dhex := hex.EncodeToString(derived)
				if !seen[dhex] {
					seen[dhex] = true
					keys = append(keys, derived)
					derivedFromPass = true
				}
			}
		}
	}
	return keys, derivedFromPass
}

func (h *Host) openAccountSQLiteDB(slot *accountSlot, wxid, storageDir, relPath string) (*sqlite3read.DB, int64, error) {
	fullPath := filepath.Join(storageDir, filepath.FromSlash(relPath))
	st, err := os.Stat(fullPath)
	if (err != nil || st.Size() < 100) && wxid != "" {
		decPath := filepath.Join(h.cfg.DataDir, "decrypted", filepath.Base(wxid), filepath.FromSlash(relPath))
		if dst, derr := os.Stat(decPath); derr == nil && dst.Size() >= 100 {
			fullPath = decPath
			st = dst
			err = nil
		}
	}
	if err != nil || st.Size() < 100 {
		return nil, 0, errors.New("db missing or empty")
	}

	walPath := fullPath + "-wal"
	var walMtimeNano int64
	var walSize int64
	if wst, werr := os.Stat(walPath); werr == nil && !wst.IsDir() {
		walMtimeNano = wst.ModTime().UnixNano()
		walSize = wst.Size()
	}
	effectiveBytes := st.Size() + walSize

	h.cacheMu.Lock()
	if cached, ok := h.dbCache[fullPath]; ok &&
		cached.mtimeNano == st.ModTime().UnixNano() &&
		cached.size == st.Size() &&
		cached.walMtimeNano == walMtimeNano &&
		cached.walSize == walSize {
		cached.lastUsed = time.Now()
		h.dbCache[fullPath] = cached
		h.cacheMu.Unlock()
		return cached.db, effectiveBytes, nil
	}
	h.cacheMu.Unlock()

	const largeShardThreshold = 32 * 1024 * 1024
	if st.Size() > largeShardThreshold {
		evictedLarge := 0
		h.cacheMu.Lock()
		for k, entry := range h.dbCache {
			if k != fullPath && entry.size > largeShardThreshold {
				delete(h.dbCache, k)
				evictedLarge++
			}
		}
		h.cacheMu.Unlock()
		if evictedLarge > 0 {
			debug.FreeOSMemory()
		}
	}

	rawBytes, err := os.ReadFile(fullPath)
	if err != nil {
		return nil, 0, err
	}
	var walBytes []byte
	if walSize >= sqlcipher4.WALHeaderSize+sqlcipher4.WALFrameHeaderSize+sqlcipher4.DefaultPageSize {
		walBytes, _ = os.ReadFile(walPath)
	}

	var plainBytes []byte
	var verifiedKey []byte
	var dbSalt []byte

	if len(rawBytes) >= 16 && bytes.Equal(rawBytes[:16], sqlcipher4.SQLiteHeaderMagic) {
		plainBytes = rawBytes
		if len(walBytes) > 0 {
			if merged, _, werr := sqlcipher4.ApplyWALFrames(nil, nil, plainBytes, walBytes); werr == nil {
				plainBytes = merged
			}
		}
	} else {
		if len(rawBytes) < sqlcipher4.DefaultPageSize {
			return nil, 0, sqlcipher4.ErrInvalidDBSize
		}
		alignedLen := (len(rawBytes) / sqlcipher4.DefaultPageSize) * sqlcipher4.DefaultPageSize
		encAligned := rawBytes[:alignedLen]
		dbSalt = encAligned[:sqlcipher4.SaltSize]

		tryDecryptWithKnownKeys := func() {
			cands, derivedFromPass := h.candidateKeysForDB(slot, wxid, relPath, dbSalt)
			for _, candKey := range cands {
				if sqlcipher4.VerifyRawKeyPage1(candKey, encAligned[:sqlcipher4.DefaultPageSize]) {
					dec, decErr := sqlcipher4.DecryptDatabasePages(candKey, encAligned)
					if decErr == nil {
						plainBytes = dec
						verifiedKey = candKey
						if derivedFromPass && slot != nil {
							khex := hex.EncodeToString(candKey)
							h.mu.Lock()
							if slot.DBKeys == nil {
								slot.DBKeys = make(map[string]string)
							}
							needSave := slot.DBKeys[relPath] != khex
							slot.DBKeys[relPath] = khex
							slot.KeyRequired = false
							passHex := slot.PassphraseHex
							rawHex := slot.RawKeyHex
							cpKeys := make(map[string]string, len(slot.DBKeys))
							for k, v := range slot.DBKeys {
								cpKeys[k] = v
							}
							h.mu.Unlock()
							if needSave {
								h.saveCachedKeys(wxid, passHex, rawHex, cpKeys)
							}
						}
						break
					}
				}
			}
		}
		tryDecryptWithKnownKeys()
		if len(plainBytes) == 0 && slot != nil {
			h.tryExtractAndCacheSQLCipherKeys(slot, wxid)
			tryDecryptWithKnownKeys()
		}
		if len(plainBytes) > 0 && len(walBytes) > 0 && len(verifiedKey) == sqlcipher4.KeySize {
			if merged, _, werr := sqlcipher4.ApplyWALFrames(verifiedKey, dbSalt, plainBytes, walBytes); werr == nil {
				plainBytes = merged
			}
		}
		if len(plainBytes) > 0 {
			decTarget := filepath.Join(h.cfg.DataDir, "decrypted", filepath.Base(wxid), filepath.FromSlash(relPath))
			shouldWrite := true
			if est, eerr := os.Stat(decTarget); eerr == nil && est.Size() > int64(len(plainBytes))*2 {
				shouldWrite = false
			}
			if shouldWrite {
				_ = os.MkdirAll(filepath.Dir(decTarget), 0o700)
				_ = os.WriteFile(decTarget, plainBytes, 0o600)
			}
		}
	}
	if len(plainBytes) == 0 && wxid != "" {
		decFallback := filepath.Join(h.cfg.DataDir, "decrypted", filepath.Base(wxid), filepath.FromSlash(relPath))
		if fb, ferr := os.ReadFile(decFallback); ferr == nil && len(fb) >= 16 && bytes.Equal(fb[:16], sqlcipher4.SQLiteHeaderMagic) {
			plainBytes = fb
			effectiveBytes = int64(len(fb))
		}
	}
	if len(plainBytes) == 0 {
		if slot != nil {
			h.mu.Lock()
			slot.KeyRequired = true
			h.mu.Unlock()
		}
		return nil, 0, errors.New("sqlcipher4 key unavailable or verification failed")
	}

	parsedDB, err := sqlite3read.OpenBytes(plainBytes)
	if err != nil {
		return nil, 0, err
	}

	if slot != nil {
		h.mu.Lock()
		slot.KeyRequired = false
		h.mu.Unlock()
	}

	h.cacheMu.Lock()
	h.dbCache[fullPath] = cachedSQLiteEntry{
		mtimeNano:    st.ModTime().UnixNano(),
		size:         st.Size(),
		walMtimeNano: walMtimeNano,
		walSize:      walSize,
		db:           parsedDB,
		lastUsed:     time.Now(),
	}
	h.cacheMu.Unlock()

	return parsedDB, effectiveBytes, nil
}

// TriggerIncrementalSync actively scans the account's live SQLCipher 4 databases + `-wal` journals,
// refreshes contacts and conversation watermarks, and updates account snapshot stats.
func (h *Host) TriggerIncrementalSync(_ context.Context, wxid string) (*signer.BackupTriggerResult, error) {
	wxid = strings.TrimSpace(wxid)
	if wxid == "" {
		return nil, errors.New("missing wxid")
	}
	slot, storageDir := h.lookupSlotAndStorage(wxid)
	if slot == nil || storageDir == "" {
		// Re-discover in case a newly logged-in slot just flushed contact.db
		h.mu.Lock()
		h.discoverPersistedSlots()
		h.mu.Unlock()
		slot, storageDir = h.lookupSlotAndStorage(wxid)
	}
	if slot == nil || storageDir == "" {
		return nil, fmt.Errorf("未找到账号 %s 的本地微信数据目录，请先扫码登录", wxid)
	}

	h.tryExtractAndCacheSQLCipherKeys(slot, wxid)
	sessions := h.ListArchiveSessions(wxid)

	var totalMsgs int64
	var maxEndTime int64
	var totalBytes int64
	for _, s := range sessions {
		totalMsgs += int64(s.Total)
		totalBytes += s.SizeBytes
		if s.EndTime > maxEndTime {
			maxEndTime = s.EndTime
		}
	}
	if maxEndTime == 0 && len(sessions) > 0 {
		maxEndTime = time.Now().Unix()
	}

	h.mu.Lock()
	keyReq := slot.KeyRequired && len(sessions) == 0
	if len(sessions) > 0 {
		slot.LastSyncTime = maxEndTime
		slot.LastSyncSize = totalBytes
		slot.LastSyncMsgs = totalMsgs
	}
	h.mu.Unlock()

	msg := fmt.Sprintf("增量扫描完成：%d 个会话，共 %d 条消息（含实时 WAL 帧）", len(sessions), totalMsgs)
	if keyReq {
		msg = "检测到微信 4.1+ 加密数据库已落盘，但进程处于零驻留密钥保护模式，当前尚未提取到解密密钥"
	} else if len(sessions) == 0 {
		msg = "当前容器内微信暂无聊天记录（新收发的消息将自动写入并可随时增量同步）"
	}

	return &signer.BackupTriggerResult{
		TransferMode: h.DefaultTransferMode(),
		Sessions:     len(sessions),
		Messages:     totalMsgs,
		LastTime:     maxEndTime,
		LastSize:     totalBytes,
		HaveChat:     len(sessions) > 0,
		KeyRequired:  keyReq,
		BackupMsg:    msg,
	}, nil
}

// ConfigureAccountKey validates and persists an account's 64-hex SQLCipher 4 passphrase (or raw key)
// against existing `.db` shards on disk and caches derived per-DB keys immediately.
func (h *Host) ConfigureAccountKey(wxid, passphraseHex, rawKeyHex string) (int, error) {
	wxid = strings.TrimSpace(wxid)
	passphraseHex = strings.ToLower(strings.TrimSpace(passphraseHex))
	rawKeyHex = strings.ToLower(strings.TrimSpace(rawKeyHex))
	if wxid == "" {
		return 0, errors.New("missing wxid")
	}
	if passphraseHex != "" {
		if b, err := hex.DecodeString(passphraseHex); err != nil || len(b) != sqlcipher4.KeySize {
			return 0, errors.New("passphrase 必须是 64 位十六进制字符串（32 字节）")
		}
	}
	if rawKeyHex != "" {
		if b, err := hex.DecodeString(rawKeyHex); err != nil || len(b) != sqlcipher4.KeySize {
			return 0, errors.New("raw_key 必须是 64 位十六进制字符串（32 字节）")
		}
	}
	if passphraseHex == "" && rawKeyHex == "" {
		return 0, errors.New("请提供 passphrase 或 raw_key")
	}

	slot, storageDir := h.lookupSlotAndStorage(wxid)
	existingPass, existingRaw, dbKeys := h.loadCachedKeys(wxid)
	if passphraseHex == "" {
		passphraseHex = existingPass
	}
	if rawKeyHex == "" {
		rawKeyHex = existingRaw
	}

	verified := 0
	if storageDir != "" {
		var passBytes, rawBytes []byte
		if passphraseHex != "" {
			passBytes, _ = hex.DecodeString(passphraseHex)
		}
		if rawKeyHex != "" {
			rawBytes, _ = hex.DecodeString(rawKeyHex)
		}
		_ = filepath.WalkDir(storageDir, func(p string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() || !strings.HasSuffix(d.Name(), ".db") {
				return nil
			}
			rel, rerr := filepath.Rel(storageDir, p)
			if rerr != nil {
				return nil
			}
			rel = filepath.ToSlash(rel)
			f, ferr := os.Open(p)
			if ferr != nil {
				return nil
			}
			page1 := make([]byte, sqlcipher4.DefaultPageSize)
			_, rerr = f.Read(page1)
			_ = f.Close()
			if rerr != nil {
				return nil
			}
			if len(rawBytes) == sqlcipher4.KeySize && sqlcipher4.VerifyRawKeyPage1(rawBytes, page1) {
				dbKeys[rel] = hex.EncodeToString(rawBytes)
				verified++
				return nil
			}
			if len(passBytes) == sqlcipher4.KeySize {
				derived := sqlcipher4.DeriveRawKeyFromPassphrase(passBytes, page1[:sqlcipher4.SaltSize])
				if sqlcipher4.VerifyRawKeyPage1(derived, page1) {
					dbKeys[rel] = hex.EncodeToString(derived)
					verified++
				}
			}
			return nil
		})
		if verified == 0 {
			return 0, errors.New("密钥 HMAC-SHA512 校验未通过，与当前账号数据库不匹配")
		}
	}

	h.saveCachedKeys(wxid, passphraseHex, rawKeyHex, dbKeys)
	if slot != nil {
		h.mu.Lock()
		slot.PassphraseHex = passphraseHex
		slot.RawKeyHex = rawKeyHex
		if slot.DBKeys == nil {
			slot.DBKeys = make(map[string]string)
		}
		for k, v := range dbKeys {
			slot.DBKeys[k] = v
		}
		slot.KeyRequired = false
		h.mu.Unlock()

		h.cacheMu.Lock()
		h.dbCache = make(map[string]cachedSQLiteEntry)
		h.cacheMu.Unlock()

		h.enrichSlotProfileFromContacts(slot, wxid)
	}
	return verified, nil
}

func (h *Host) readContactsMap(slot *accountSlot, wxid, storageDir string) map[string]contactProfile {
	out := make(map[string]contactProfile)
	db, _, err := h.openAccountSQLiteDB(slot, wxid, storageDir, "contact/contact.db")
	if err != nil {
		return out
	}

	for _, tbl := range []string{"contact", "Contact", "WCContact"} {
		if !db.HasTable(tbl) {
			continue
		}
		_ = db.ScanTable(tbl, func(_ int64, row sqlite3read.Row) bool {
			user := firstNonEmpty(
				sqlite3read.AsString(row["username"]),
				sqlite3read.AsString(row["m_nsusrname"]),
			)
			if user == "" {
				return true
			}
			nick := firstNonEmpty(
				sqlite3read.AsString(row["nick_name"]),
				sqlite3read.AsString(row["nickname"]),
			)
			remark := firstNonEmpty(
				sqlite3read.AsString(row["remark"]),
				sqlite3read.AsString(row["m_nsremark"]),
			)
			alias := firstNonEmpty(
				sqlite3read.AsString(row["alias"]),
				sqlite3read.AsString(row["m_nsaliasname"]),
			)
			head := firstNonEmpty(
				sqlite3read.AsString(row["small_head_url"]),
				sqlite3read.AsString(row["big_head_url"]),
				sqlite3read.AsString(row["m_nsheadimgurl"]),
			)
			ctype := int(sqlite3read.AsInt64(row["local_type"]))
			if ctype == 0 {
				ctype = int(sqlite3read.AsInt64(row["type"]))
			}
			out[user] = contactProfile{
				Wxid:        user,
				Nickname:    firstNonEmpty(remark, nick, user),
				Remark:      remark,
				Alias:       alias,
				Head:        head,
				ContactType: ctype,
			}
			return true
		})
	}
	return out
}

func (h *Host) enrichSlotProfileFromContacts(slot *accountSlot, wxid string) {
	if slot == nil || slot.HomeDir == "" || wxid == "" {
		return
	}
	_, storageDir := findAccountStorageDir(slot.HomeDir, wxid)
	if storageDir == "" {
		return
	}
	contacts := h.readContactsMap(slot, wxid, storageDir)
	if self, ok := contacts[wxid]; ok {
		h.mu.Lock()
		if self.Nickname != "" {
			slot.Nickname = self.Nickname
		}
		if self.Alias != "" {
			slot.Alias = self.Alias
		}
		if self.Head != "" {
			slot.Head = self.Head
		}
		h.mu.Unlock()
	}
}

func listMessageShardRelPaths(storageDir string) []string {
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
		if strings.HasPrefix(name, "message_") && strings.HasSuffix(name, ".db") && !strings.Contains(name, "fts") && !strings.Contains(name, "resource") {
			rels = append(rels, "message/"+name)
		}
	}
	sort.Strings(rels)
	return rels
}

func (h *Host) listAccountMessageShards(wxid, storageDir string) []string {
	seen := make(map[string]bool)
	var out []string
	for _, rel := range listMessageShardRelPaths(storageDir) {
		if !seen[rel] {
			seen[rel] = true
			out = append(out, rel)
		}
	}
	if wxid != "" {
		decDir := filepath.Join(h.cfg.DataDir, "decrypted", filepath.Base(wxid))
		for _, rel := range listMessageShardRelPaths(decDir) {
			if !seen[rel] {
				seen[rel] = true
				out = append(out, rel)
			}
		}
	}
	sort.Strings(out)
	return out
}

func talkerTableMD5Name(talker string) string {
	sum := md5.Sum([]byte(talker))
	return "Msg_" + hex.EncodeToString(sum[:])
}

func cleanGroupMessageSpeaker(isGroup bool, selfWxid string, senderFromID string, rawContent string) (speak string, isSelf bool, content string) {
	content = rawContent
	speak = senderFromID
	if isGroup && strings.Contains(rawContent, ":\n") {
		idx := strings.Index(rawContent, ":\n")
		prefix := strings.TrimSpace(rawContent[:idx])
		if prefix != "" && !strings.ContainsAny(prefix, " \t\r\n<>") && len(prefix) <= 64 {
			if speak == "" {
				speak = prefix
			}
			content = rawContent[idx+2:]
		}
	}
	if speak == selfWxid {
		isSelf = true
	}
	return speak, isSelf, content
}

// ListArchiveSessions decrypts WeChat 4.x contact.db + message_*.db (+ -wal) shards in pure Go and returns all conversation summaries.
func (h *Host) ListArchiveSessions(wxid string) []signer.ArchiveSession {
	slot, storageDir := h.lookupSlotAndStorage(wxid)
	if storageDir == "" {
		return nil
	}
	contacts := h.readContactsMap(slot, wxid, storageDir)
	if self, ok := contacts[wxid]; ok && slot != nil {
		h.mu.Lock()
		if self.Nickname != "" {
			slot.Nickname = self.Nickname
		}
		if self.Alias != "" {
			slot.Alias = self.Alias
		}
		if self.Head != "" {
			slot.Head = self.Head
		}
		h.mu.Unlock()
	}

	type aggStat struct {
		total     int
		endTime   int64
		preview   string
		bytes     int64
		latestRaw any
		isGroup   bool
	}
	stats := make(map[string]*aggStat)

	for _, rel := range h.listAccountMessageShards(wxid, storageDir) {
		db, dbSize, err := h.openAccountSQLiteDB(slot, wxid, storageDir, rel)
		if err != nil {
			continue
		}

		if db.HasTable("Name2Id") {
			var talkers []string
			_ = db.ScanTable("Name2Id", func(_ int64, row sqlite3read.Row) bool {
				u := strings.TrimSpace(sqlite3read.AsString(row["user_name"]))
				if u != "" {
					talkers = append(talkers, u)
				}
				return true
			})
			for _, talker := range talkers {
				tbl := talkerTableMD5Name(talker)
				if !db.HasTable(tbl) {
					continue
				}
				st := stats[talker]
				if st == nil {
					st = &aggStat{}
					stats[talker] = st
				}
				isGroup := strings.HasSuffix(talker, "@chatroom")
				st.isGroup = isGroup
				_ = db.ScanTable(tbl, func(_ int64, row sqlite3read.Row) bool {
					st.total++
					ct := sqlite3read.AsInt64(row["create_time"])
					mc := row["message_content"]
					switch x := mc.(type) {
					case string:
						st.bytes += int64(len(x))
					case []byte:
						st.bytes += int64(len(x))
					}
					if ct >= st.endTime {
						st.endTime = ct
						st.latestRaw = mc
					}
					return true
				})
				if st.total == 0 && st.bytes == 0 {
					delete(stats, talker)
				} else if st.bytes == 0 {
					st.bytes = dbSize / int64(len(talkers)+1)
				}
			}
		}

		for _, unifiedTbl := range []string{"MSG", "Msg"} {
			if !db.HasTable(unifiedTbl) {
				continue
			}
			_ = db.ScanTable(unifiedTbl, func(_ int64, row sqlite3read.Row) bool {
				talker := strings.TrimSpace(sqlite3read.AsString(row["strtalker"]))
				if talker == "" {
					return true
				}
				st := stats[talker]
				if st == nil {
					st = &aggStat{}
					stats[talker] = st
				}
				st.total++
				ct := sqlite3read.AsInt64(row["createtime"])
				txt := sqlite3read.AsString(row["strcontent"])
				st.bytes += int64(len(txt))
				if ct >= st.endTime {
					st.endTime = ct
					if txt != "" {
						st.preview = truncateRunes(txt, 80)
					}
				}
				return true
			})
		}
	}

	out := make([]signer.ArchiveSession, 0, len(stats))
	var maxEnd int64
	var sumBytes int64
	var sumMsgs int64
	for talker, st := range stats {
		if talker == "" || st.total <= 0 {
			continue
		}
		if st.preview == "" && st.latestRaw != nil {
			rawTxt := sqlite3read.AsString(st.latestRaw)
			_, _, cleanTxt := cleanGroupMessageSpeaker(st.isGroup, wxid, "", rawTxt)
			if cleanTxt != "" {
				st.preview = truncateRunes(cleanTxt, 80)
			}
		}
		prof := contacts[talker]
		isGroup := strings.HasSuffix(talker, "@chatroom")
		ctype := prof.ContactType
		if ctype == 0 {
			ctype = 1
		}
		if st.endTime > maxEnd {
			maxEnd = st.endTime
		}
		sumBytes += st.bytes
		sumMsgs += int64(st.total)
		out = append(out, signer.ArchiveSession{
			Wxid:           talker,
			Nickname:       firstNonEmpty(prof.Nickname, talker),
			Remark:         prof.Remark,
			Alias:          prof.Alias,
			Head:           prof.Head,
			IsGroup:        isGroup,
			ContactType:    ctype,
			Total:          st.total,
			EndTime:        st.endTime,
			DisplayContent: st.preview,
			SizeBytes:      st.bytes,
		})
	}

	if slot != nil && len(out) > 0 {
		h.mu.Lock()
		slot.LastSyncTime = maxEnd
		slot.LastSyncSize = sumBytes
		slot.LastSyncMsgs = sumMsgs
		h.mu.Unlock()
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].EndTime != out[j].EndTime {
			return out[i].EndTime > out[j].EndTime
		}
		return out[i].Wxid < out[j].Wxid
	})
	return out
}

// QueryArchiveMessages decrypts and queries paginated chat messages for a single conversation (sorted ascending by CreateTime).
func (h *Host) QueryArchiveMessages(wxid, sess string, page, size int) ([]signer.ArchiveMessage, int) {
	return h.QueryArchiveMessagesFiltered(wxid, sess, page, size, "", 0)
}

func (h *Host) QueryArchiveMessagesFiltered(wxid, sess string, page, size int, onlyShard string, minTime int64) ([]signer.ArchiveMessage, int) {
	slot, storageDir := h.lookupSlotAndStorage(wxid)
	if storageDir == "" || sess == "" {
		return nil, 0
	}
	contacts := h.readContactsMap(slot, wxid, storageDir)
	isGroup := strings.HasSuffix(sess, "@chatroom")
	targetTbl := talkerTableMD5Name(sess)

	var all []signer.ArchiveMessage

	for _, rel := range h.listAccountMessageShards(wxid, storageDir) {
		if onlyShard != "" && filepath.Base(rel) != onlyShard && rel != onlyShard {
			continue
		}
		db, _, err := h.openAccountSQLiteDB(slot, wxid, storageDir, rel)
		if err != nil {
			continue
		}

		idToUser := make(map[int64]string)
		if db.HasTable("Name2Id") {
			_ = db.ScanTable("Name2Id", func(rowid int64, row sqlite3read.Row) bool {
				u := strings.TrimSpace(sqlite3read.AsString(row["user_name"]))
				if u != "" {
					idToUser[rowid] = u
				}
				return true
			})
		}

		if db.HasTable(targetTbl) {
			_ = db.ScanTable(targetTbl, func(rowid int64, row sqlite3read.Row) bool {
				localID := sqlite3read.AsInt64(row["local_id"])
				if localID == 0 {
					localID = rowid
				}
				svrID := sqlite3read.AsInt64(row["server_id"])
				msgType := int32(sqlite3read.AsInt64(row["local_type"]))
				if msgType > 65535 {
					msgType = int32(uint32(msgType) & 0xffff)
				}
				createTime := sqlite3read.AsInt64(row["create_time"])
				if minTime > 0 && createTime < minTime {
					return true
				}
				senderID := sqlite3read.AsInt64(row["real_sender_id"])
				senderWxid := idToUser[senderID]
				rawContent := sqlite3read.AsString(row["message_content"])

				speak, isSelf, cleanContent := cleanGroupMessageSpeaker(isGroup, wxid, senderWxid, rawContent)
				if !isGroup && speak == "" {
					speak = sess
				}
				if speak == wxid {
					isSelf = true
				}
				speakName := speak
				if p, ok := contacts[speak]; ok && p.Nickname != "" {
					speakName = p.Nickname
				}

				msgID := strconv.FormatInt(localID, 10)
				var newMsgID string
				if svrID != 0 {
					newMsgID = strconv.FormatInt(svrID, 10)
					msgID = newMsgID
				}
				all = append(all, signer.ArchiveMessage{
					ID:         msgID,
					NewMsgID:   newMsgID,
					Session:    sess,
					Speak:      speak,
					SpeakName:  speakName,
					IsSelf:     isSelf,
					MsgType:    msgType,
					CreateTime: createTime,
					Content:    cleanContent,
				})
				return true
			})
		}

		for _, unifiedTbl := range []string{"MSG", "Msg"} {
			if !db.HasTable(unifiedTbl) {
				continue
			}
			_ = db.ScanTable(unifiedTbl, func(rowid int64, row sqlite3read.Row) bool {
				talker := strings.TrimSpace(sqlite3read.AsString(row["strtalker"]))
				if talker != sess {
					return true
				}
				localID := sqlite3read.AsInt64(row["localid"])
				if localID == 0 {
					localID = rowid
				}
				svrID := sqlite3read.AsInt64(row["msgsvrid"])
				msgType := int32(sqlite3read.AsInt64(row["type"]))
				isSelf := sqlite3read.AsInt64(row["issender"]) == 1
				createTime := sqlite3read.AsInt64(row["createtime"])
				rawContent := sqlite3read.AsString(row["strcontent"])

				senderHint := sess
				if isSelf {
					senderHint = wxid
				}
				speak, selfResolved, cleanContent := cleanGroupMessageSpeaker(isGroup, wxid, senderHint, rawContent)
				if isSelf {
					selfResolved = true
					speak = wxid
				}
				speakName := speak
				if p, ok := contacts[speak]; ok && p.Nickname != "" {
					speakName = p.Nickname
				}
				msgID := strconv.FormatInt(localID, 10)
				var newMsgID string
				if svrID != 0 {
					newMsgID = strconv.FormatInt(svrID, 10)
					msgID = newMsgID
				}
				all = append(all, signer.ArchiveMessage{
					ID:         msgID,
					NewMsgID:   newMsgID,
					Session:    sess,
					Speak:      speak,
					SpeakName:  speakName,
					IsSelf:     selfResolved,
					MsgType:    msgType,
					CreateTime: createTime,
					Content:    cleanContent,
				})
				return true
			})
		}
	}

	sort.Slice(all, func(i, j int) bool {
		if all[i].CreateTime != all[j].CreateTime {
			return all[i].CreateTime < all[j].CreateTime
		}
		return all[i].ID < all[j].ID
	})

	total := len(all)
	if page < 1 {
		page = 1
	}
	if size < 1 {
		size = 200
	}
	start := (page - 1) * size
	if start >= total {
		return []signer.ArchiveMessage{}, total
	}
	end := start + size
	if end > total {
		end = total
	}
	return all[start:end], total
}

func truncateRunes(s string, maxRunes int) string {
	s = strings.ReplaceAll(strings.ReplaceAll(strings.TrimSpace(s), "\r\n", " "), "\n", " ")
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "..."
}

func (h *Host) activeScreencastDisplay() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	var best *accountSlot
	for _, s := range h.slotsByCID {
		if s.DisplayNum > 0 && s.xvfbCmd != nil && s.xvfbCmd.ProcessState == nil {
			if best == nil || s.CreatedAt.After(best.CreatedAt) {
				best = s
			}
		}
	}
	if best != nil {
		return best.DisplayNum
	}
	for _, s := range h.slotsByWxid {
		if s.DisplayNum > 0 && s.xvfbCmd != nil && s.xvfbCmd.ProcessState == nil {
			return s.DisplayNum
		}
	}
	return 0
}

func (h *Host) ScreencastRunning() bool {
	return h.activeScreencastDisplay() > 0
}

func (h *Host) StopScreencast() {}

func (h *Host) CaptureScreencastJPEG(ctx context.Context) ([]byte, int, int, error) {
	disp := h.activeScreencastDisplay()
	if disp <= 0 {
		return nil, 0, 0, errors.New("no active Xvfb display")
	}
	cmd := exec.CommandContext(ctx, h.cfg.XwdBin, "-root", "-silent", "-display", ":"+strconv.Itoa(disp))
	rawXWD, err := cmd.Output()
	if err != nil {
		return nil, 0, 0, err
	}
	return DecodeXWDToJPEG(rawXWD, 80)
}

func (h *Host) DispatchScreencastInput(ctx context.Context, evt signer.ScreencastInputEvent) error {
	disp := h.activeScreencastDisplay()
	if disp <= 0 {
		return errors.New("no active Xvfb display")
	}
	displayEnv := "DISPLAY=:" + strconv.Itoa(disp)
	runXdo := func(args ...string) error {
		cmd := exec.CommandContext(ctx, h.cfg.XdotoolBin, args...)
		cmd.Env = append(os.Environ(), displayEnv)
		return cmd.Run()
	}

	switch evt.Type {
	case "mouse":
		x := strconv.Itoa(int(math.Max(0, math.Round(evt.X))))
		y := strconv.Itoa(int(math.Max(0, math.Round(evt.Y))))
		switch evt.Event {
		case "mouseMoved":
			return runXdo("mousemove", x, y)
		case "mousePressed":
			return runXdo("mousemove", x, y, "mousedown", "1")
		case "mouseReleased":
			return runXdo("mousemove", x, y, "mouseup", "1")
		}
	case "key":
		sym := sanitizeX11Keysym(evt.Key)
		if sym == "" {
			return nil
		}
		switch evt.Event {
		case "keyDown":
			return runXdo("keydown", sym)
		case "keyUp":
			return runXdo("keyup", sym)
		}
	}
	return nil
}

func sanitizeX11Keysym(k string) string {
	switch k {
	case "Enter":
		return "Return"
	case "Backspace":
		return "BackSpace"
	case "Escape":
		return "Escape"
	case "Tab":
		return "Tab"
	case "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown":
		return strings.TrimPrefix(k, "Arrow")
	case " ":
		return "space"
	}
	if len(k) == 1 {
		c := k[0]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
			return k
		}
	}
	return ""
}
