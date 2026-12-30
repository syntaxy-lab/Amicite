package bakchat

import (
	"crypto/hmac"
	"crypto/md5"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"amicite-protocol/internal/wire"
)

type BackupSessionTicket struct {
	ID          string
	Wxid        string
	SessionKey  []byte
	ClientHello []byte
	ServerAck   []byte
	ExpiresAt   time.Time
}

type StoredChatMessage struct {
	ID         string `json:"id"`
	NewMsgID   string `json:"new_msgid,omitempty"`
	Session    string `json:"session"`
	Speak      string `json:"speak"`
	IsSelf     bool   `json:"is_self"`
	MsgType    int32  `json:"msg_type"`
	CreateTime int64  `json:"create_time"`
	Content    string `json:"content"`
	MediaURL   string `json:"src,omitempty"`
}

type StoredSessionSummary struct {
	Wxid           string `json:"wxid"`
	Nickname       string `json:"nickname"`
	IsGroup        bool   `json:"isgroup"`
	ContactType    int    `json:"contact_type"`
	Total          int    `json:"total"`
	EndTime        int64  `json:"end_time"`
	DisplayContent string `json:"display_content"`
	SizeBytes      int64  `json:"size_bytes"`
}

type TransferProgress struct {
	BackupStatus     int     `json:"backup_status"`
	BackupMsg        string  `json:"backup_msg"`
	BackupProc       float64 `json:"backup_proc"`
	Proc1            float64 `json:"proc1"`
	Proc2            float64 `json:"proc2"`
	Proc3            float64 `json:"proc3"`
	SpeedBps         int64   `json:"speed"`
	RemainingTimeMs  int64   `json:"remaining_time"`
	TransferredCount int64   `json:"index"`
	TotalCount       int64   `json:"total"`
	TransferMode     string  `json:"transfer_mode"`
	HaveChat         bool    `json:"have_chat"`
	LastTime         int64   `json:"last_time"`
	LastSize         int64   `json:"last_size"`
}

type accountArchive struct {
	mu       sync.RWMutex
	sessions map[string]*sessionBucket
	progress TransferProgress
}

type sessionBucket struct {
	summary  StoredSessionSummary
	messages []StoredChatMessage
	seenIDs  map[string]struct{}
}

type Engine struct {
	dataDir string

	mu       sync.RWMutex
	tickets  map[string]BackupSessionTicket
	accounts map[string]*accountArchive

	tcpLn   net.Listener
	udpConn net.PacketConn
	closed  atomic.Bool
	wg      sync.WaitGroup
}

func NewEngine(dataDir string) *Engine {
	return &Engine{
		dataDir:  dataDir,
		tickets:  make(map[string]BackupSessionTicket),
		accounts: make(map[string]*accountArchive),
	}
}

func (e *Engine) Start(tcpAddr, udpAddr string) error {
	if tcpAddr != "" {
		ln, err := net.Listen("tcp", tcpAddr)
		if err != nil {
			return err
		}
		e.tcpLn = ln
		e.wg.Add(1)
		go e.acceptLoop(ln)
	}
	if udpAddr != "" {
		pc, err := net.ListenPacket("udp", udpAddr)
		if err != nil {
			if e.tcpLn != nil {
				_ = e.tcpLn.Close()
			}
			return err
		}
		e.udpConn = pc
		e.wg.Add(1)
		go e.udpDiscoveryLoop(pc)
	}
	return nil
}

func (e *Engine) TCPAddr() string {
	if e.tcpLn == nil {
		return ""
	}
	return e.tcpLn.Addr().String()
}

func (e *Engine) UDPAddr() string {
	if e.udpConn == nil {
		return ""
	}
	return e.udpConn.LocalAddr().String()
}

func (e *Engine) Close() error {
	if !e.closed.CompareAndSwap(false, true) {
		return nil
	}
	if e.tcpLn != nil {
		_ = e.tcpLn.Close()
	}
	if e.udpConn != nil {
		_ = e.udpConn.Close()
	}
	e.wg.Wait()
	return nil
}

func (e *Engine) RegisterTicket(t BackupSessionTicket) {
	if t.ExpiresAt.IsZero() {
		t.ExpiresAt = time.Now().Add(15 * time.Minute)
	}
	e.mu.Lock()
	e.tickets[t.ID] = t
	acc := e.ensureAccountLocked(t.Wxid)
	e.mu.Unlock()

	acc.mu.Lock()
	acc.progress.BackupStatus = 1
	acc.progress.BackupMsg = "等待手机端发起局域网传输"
	acc.progress.TransferMode = "v3.5"
	acc.mu.Unlock()
}

func (e *Engine) ensureAccountLocked(wxid string) *accountArchive {
	acc, ok := e.accounts[wxid]
	if !ok {
		acc = &accountArchive{
			sessions: make(map[string]*sessionBucket),
			progress: TransferProgress{
				BackupStatus: 0,
				BackupMsg:    "未备份",
				TransferMode: "v3.5",
			},
		}
		e.accounts[wxid] = acc
	}
	return acc
}

func (e *Engine) AbortTransfer(wxid string) {
	e.mu.Lock()
	for id, t := range e.tickets {
		if t.Wxid == wxid {
			delete(e.tickets, id)
		}
	}
	acc, ok := e.accounts[wxid]
	e.mu.Unlock()
	if ok {
		acc.mu.Lock()
		if acc.progress.BackupStatus > 0 && acc.progress.BackupStatus < 100 {
			acc.progress.BackupStatus = 101
			acc.progress.BackupMsg = "已取消传输"
			acc.progress.SpeedBps = 0
		}
		acc.mu.Unlock()
	}
}

func (e *Engine) DeleteAccountData(wxid string) error {
	e.mu.Lock()
	for id, t := range e.tickets {
		if t.Wxid == wxid {
			delete(e.tickets, id)
		}
	}
	delete(e.accounts, wxid)
	e.mu.Unlock()

	if e.dataDir == "" || wxid == "" {
		return nil
	}
	cleanWxid := filepath.Base(wxid)
	if cleanWxid == "." || cleanWxid == ".." || cleanWxid != wxid {
		return errors.New("bakchat: invalid wxid path")
	}
	targetDir := filepath.Join(e.dataDir, "shares", "data", "WeChatFiles", cleanWxid)
	return os.RemoveAll(targetDir)
}

func (e *Engine) GetProgress(wxid string) (TransferProgress, bool) {
	e.mu.RLock()
	acc, ok := e.accounts[wxid]
	e.mu.RUnlock()
	if !ok {
		return TransferProgress{BackupMsg: "未备份", TransferMode: "v3.5"}, false
	}
	acc.mu.RLock()
	defer acc.mu.RUnlock()
	return acc.progress, true
}

func (e *Engine) ListSessions(wxid string) []StoredSessionSummary {
	e.mu.RLock()
	acc, ok := e.accounts[wxid]
	e.mu.RUnlock()
	if !ok {
		return nil
	}
	acc.mu.RLock()
	defer acc.mu.RUnlock()
	out := make([]StoredSessionSummary, 0, len(acc.sessions))
	for _, b := range acc.sessions {
		out = append(out, b.summary)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].EndTime != out[j].EndTime {
			return out[i].EndTime > out[j].EndTime
		}
		return out[i].Wxid < out[j].Wxid
	})
	return out
}

func (e *Engine) QueryMessages(wxid, sessWxid string, page, size int) ([]StoredChatMessage, int) {
	if page < 1 {
		page = 1
	}
	if size < 1 {
		size = 200
	}
	e.mu.RLock()
	acc, ok := e.accounts[wxid]
	e.mu.RUnlock()
	if !ok {
		return nil, 0
	}
	acc.mu.RLock()
	defer acc.mu.RUnlock()
	bucket, ok := acc.sessions[sessWxid]
	if !ok {
		return nil, 0
	}
	total := len(bucket.messages)
	start := (page - 1) * size
	if start >= total {
		return []StoredChatMessage{}, total
	}
	end := start + size
	if end > total {
		end = total
	}
	cp := make([]StoredChatMessage, end-start)
	copy(cp, bucket.messages[start:end])
	return cp, total
}

func (e *Engine) udpDiscoveryLoop(pc net.PacketConn) {
	defer e.wg.Done()
	buf := make([]byte, 2048)
	for !e.closed.Load() {
		_ = pc.SetReadDeadline(time.Now().Add(1 * time.Second))
		n, addr, err := pc.ReadFrom(buf)
		if err != nil {
			continue
		}
		probe := strings.TrimSpace(string(buf[:n]))
		if strings.HasPrefix(probe, "AMICITE_DISCOVER:") {
			id := strings.TrimPrefix(probe, "AMICITE_DISCOVER:")
			e.mu.RLock()
			_, valid := e.tickets[id]
			e.mu.RUnlock()
			if valid {
				resp := fmt.Sprintf(`{"service":"amicite-protocol","id":%q,"tcp":%q,"mode":"v3.5"}`, id, e.TCPAddr())
				_, _ = pc.WriteTo([]byte(resp), addr)
			}
		}
	}
}

func (e *Engine) acceptLoop(ln net.Listener) {
	defer e.wg.Done()
	for !e.closed.Load() {
		conn, err := ln.Accept()
		if err != nil {
			if e.closed.Load() {
				return
			}
			continue
		}
		e.wg.Add(1)
		go func(c net.Conn) {
			defer e.wg.Done()
			defer c.Close()
			_ = e.handleConn(c)
		}(conn)
	}
}

type partialMedia struct {
	buf       []byte
	totalSize int32
}

func (e *Engine) handleConn(conn net.Conn) (retErr error) {
	_ = conn.SetDeadline(time.Now().Add(30 * time.Second))

	firstFrame, err := wire.ReadFrame(conn)
	if err != nil {
		return err
	}
	if firstFrame.CmdID != wire.CmdAuthenticateReq {
		return errors.New("bakchat: first frame must be CmdAuthenticateReq")
	}

	ticket, authReq, err := e.authenticateFirstFrame(firstFrame)
	if err != nil {
		return err
	}

	ackBytes := wire.EncodeAuthenticatePacket(wire.AuthenticatePacket{
		Step:    2,
		ID:      ticket.ID,
		Token:   ticket.ServerAck,
		Version: authReq.Version,
		Status:  0,
	})
	sealedAck, ackFlags, err := wire.SealPayload(ticket.SessionKey, ackBytes, false)
	if err != nil {
		return err
	}
	if err := wire.WriteFrame(conn, wire.Frame{
		Seq:     firstFrame.Seq,
		CmdID:   wire.CmdAuthenticateResp,
		Flags:   ackFlags,
		Payload: sealedAck,
	}); err != nil {
		return err
	}

	e.mu.Lock()
	acc := e.ensureAccountLocked(ticket.Wxid)
	e.mu.Unlock()

	started := false
	finished := false
	defer func() {
		if !started || finished {
			return
		}
		acc.mu.RLock()
		hasSessions := len(acc.sessions) > 0
		acc.mu.RUnlock()
		if hasSessions {
			_ = e.flushJournal(ticket.Wxid, acc)
		}
		msg := "备份连接异常中断"
		var netErr net.Error
		if errors.Is(retErr, io.EOF) || retErr == nil {
			msg = "连接在收到完成信号前断开"
		} else if errors.As(retErr, &netErr) && netErr.Timeout() {
			msg = "连接超时，未收到完成信号"
		}
		if hasSessions {
			msg += "，已保留部分解析数据"
		}
		acc.mu.Lock()
		if acc.progress.BackupStatus > 0 && acc.progress.BackupStatus < 100 {
			acc.progress.BackupStatus = 102
			acc.progress.BackupMsg = msg
			acc.progress.SpeedBps = 0
			acc.progress.RemainingTimeMs = 0
			acc.progress.HaveChat = len(acc.sessions) > 0
		}
		acc.mu.Unlock()
	}()

	startedAt := time.Now()
	var bytesTransferred int64
	mediaChunks := make(map[string]*partialMedia)

	for !e.closed.Load() {
		_ = conn.SetDeadline(time.Now().Add(120 * time.Second))
		frame, err := wire.ReadFrame(conn)
		if err != nil {
			return err
		}
		plain, err := wire.OpenPayload(ticket.SessionKey, frame.Payload, frame.Flags)
		if err != nil {
			return err
		}

		switch frame.CmdID {
		case wire.CmdBackupStartReq:
			req, err := wire.DecodeBackupStartPacket(plain)
			if err != nil {
				return err
			}
			started = true
			acc.mu.Lock()
			acc.progress.BackupStatus = 5
			acc.progress.BackupMsg = "正在高速流式接收并直写归档"
			acc.progress.TotalCount = int64(req.MsgCount)
			acc.progress.TransferredCount = 0
			acc.progress.BackupProc = 0.01
			acc.progress.Proc1 = 0.01
			acc.progress.TransferMode = "v3.5"
			acc.mu.Unlock()

			respPlain := wire.EncodeBackupStartPacket(wire.BackupStartPacket{
				ID:           ticket.ID,
				Status:       0,
				TransferMode: "v3.5",
			})
			sealed, fl, err := wire.SealPayload(ticket.SessionKey, respPlain, false)
			if err != nil {
				return err
			}
			if err := wire.WriteFrame(conn, wire.Frame{
				Seq:     frame.Seq,
				CmdID:   wire.CmdBackupStartResp,
				Flags:   fl,
				Payload: sealed,
			}); err != nil {
				return err
			}

		case wire.CmdBackupDataPush:
			push, err := wire.DecodeDataPushPacket(plain)
			if err != nil {
				return err
			}
			bytesTransferred += int64(len(push.Data))
			if push.DataType == wire.DataTypeChatProtobuf {
				items, err := wire.DecodeBakChatMsgList(push.Data)
				if err != nil {
					return err
				}
				e.ingestMessages(ticket.Wxid, acc, items, bytesTransferred, startedAt)
			} else if push.DataType == wire.DataTypeMediaChunk {
				if err := e.ingestMediaChunk(ticket.Wxid, push, mediaChunks); err != nil {
					return err
				}
			}

			ackPlain := wire.EncodeDataRespPacket(wire.DataRespPacket{
				DataID:      push.DataID,
				DataType:    push.DataType,
				StartOffset: push.StartOffset,
				EndOffset:   push.EndOffset,
				Status:      0,
			})
			sealed, fl, err := wire.SealPayload(ticket.SessionKey, ackPlain, false)
			if err != nil {
				return err
			}
			if err := wire.WriteFrame(conn, wire.Frame{
				Seq:     frame.Seq,
				CmdID:   wire.CmdBackupDataResp,
				Flags:   fl,
				Payload: sealed,
			}); err != nil {
				return err
			}

		case wire.CmdBackupFinishReq:
			if err := e.flushJournal(ticket.Wxid, acc); err != nil {
				return err
			}
			acc.mu.Lock()
			acc.progress.BackupStatus = 100
			acc.progress.BackupMsg = "备份完成"
			acc.progress.BackupProc = 1
			acc.progress.Proc1 = 1
			acc.progress.Proc2 = 1
			acc.progress.Proc3 = 1
			acc.progress.SpeedBps = 0
			acc.progress.RemainingTimeMs = 0
			acc.progress.HaveChat = len(acc.sessions) > 0
			acc.progress.LastSize = bytesTransferred
			acc.mu.Unlock()
			finished = true
			return nil
		}
	}
	return nil
}

func (e *Engine) authenticateFirstFrame(f wire.Frame) (BackupSessionTicket, wire.AuthenticatePacket, error) {
	now := time.Now()
	e.mu.RLock()
	candidates := make([]BackupSessionTicket, 0, len(e.tickets))
	for _, t := range e.tickets {
		if now.Before(t.ExpiresAt) {
			candidates = append(candidates, t)
		}
	}
	e.mu.RUnlock()

	for _, cand := range candidates {
		plain, err := wire.OpenPayload(cand.SessionKey, f.Payload, f.Flags)
		if err != nil {
			continue
		}
		pkt, err := wire.DecodeAuthenticatePacket(plain)
		if err != nil {
			continue
		}
		if pkt.ID == cand.ID && hmac.Equal(pkt.Token, cand.ClientHello) {
			return cand, pkt, nil
		}
	}
	return BackupSessionTicket{}, wire.AuthenticatePacket{}, errors.New("bakchat: session ticket authentication failed")
}

func (e *Engine) ingestMessages(
	ownerWxid string,
	acc *accountArchive,
	items []wire.BakChatMsgItem,
	bytesSoFar int64,
	startedAt time.Time,
) {
	acc.mu.Lock()
	defer acc.mu.Unlock()

	latestTs := acc.progress.LastTime
	for idx, item := range items {
		peer := item.FromUserName
		isSelf := false
		if item.FromUserName == ownerWxid {
			peer = item.ToUserName
			isSelf = true
		}
		if peer == "" {
			continue
		}
		isGroup := strings.HasSuffix(peer, "@chatroom")
		speak := item.FromUserName
		content := item.Content
		if isGroup && !isSelf {
			if colonIdx := strings.Index(content, ":\n"); colonIdx > 0 && colonIdx < 64 {
				senderCandidate := strings.TrimSpace(content[:colonIdx])
				if senderCandidate != "" && !strings.ContainsAny(senderCandidate, " \t\r\n") {
					speak = senderCandidate
					content = content[colonIdx+2:]
				}
			}
		}

		bucket, exists := acc.sessions[peer]
		if !exists {
			contactType := 1
			if isGroup {
				contactType = 2
			}
			bucket = &sessionBucket{
				summary: StoredSessionSummary{
					Wxid:        peer,
					Nickname:    peer,
					IsGroup:     isGroup,
					ContactType: contactType,
				},
				seenIDs: make(map[string]struct{}),
			}
			acc.sessions[peer] = bucket
		}

		msgID := ""
		newMsgIDStr := ""
		if item.NewMsgID > 0 {
			newMsgIDStr = strconv.FormatUint(item.NewMsgID, 10)
			msgID = newMsgIDStr
		} else {
			msgID = fmt.Sprintf("%s_%d_%d_%d", peer, item.ClientTime, item.MsgSeq, idx)
		}
		if _, dup := bucket.seenIDs[msgID]; dup {
			continue
		}
		bucket.seenIDs[msgID] = struct{}{}

		mediaURL := ""
		if len(item.MediaIDs) > 0 && item.MediaIDs[0] != "" {
			h := md5.Sum([]byte(peer))
			sessHash := hex.EncodeToString(h[:])
			mediaURL = fmt.Sprintf("/WeChatFiles/%s/BackupFiles/native_v35/media/%s/%s", ownerWxid, sessHash, filepath.Base(item.MediaIDs[0]))
		}

		stored := StoredChatMessage{
			ID:         msgID,
			NewMsgID:   newMsgIDStr,
			Session:    peer,
			Speak:      speak,
			IsSelf:     isSelf,
			MsgType:    item.MsgType,
			CreateTime: item.ClientTime,
			Content:    content,
			MediaURL:   mediaURL,
		}
		bucket.messages = append(bucket.messages, stored)
		bucket.summary.Total = len(bucket.messages)
		bucket.summary.SizeBytes += int64(len(content))
		if item.ClientTime >= bucket.summary.EndTime {
			bucket.summary.EndTime = item.ClientTime
			bucket.summary.DisplayContent = content
		}
		if item.ClientTime > latestTs {
			latestTs = item.ClientTime
		}
		acc.progress.TransferredCount++
	}

	acc.progress.LastTime = latestTs
	acc.progress.LastSize = bytesSoFar
	acc.progress.HaveChat = len(acc.sessions) > 0
	elapsedSec := time.Since(startedAt).Seconds()
	if elapsedSec > 0.005 {
		acc.progress.SpeedBps = int64(float64(bytesSoFar) / elapsedSec)
	}
	if acc.progress.TotalCount > 0 {
		ratio := float64(acc.progress.TransferredCount) / float64(acc.progress.TotalCount)
		if ratio > 0.99 {
			ratio = 0.99
		}
		acc.progress.BackupProc = ratio
		acc.progress.Proc1 = ratio
		acc.progress.Proc2 = ratio
	}
}

func (e *Engine) ingestMediaChunk(ownerWxid string, push wire.DataPushPacket, partials map[string]*partialMedia) error {
	if e.dataDir == "" || push.DataID == "" {
		return nil
	}
	pm, ok := partials[push.DataID]
	if !ok {
		size := push.TotalSize
		if size < push.EndOffset {
			size = push.EndOffset
		}
		if size < 0 || size > wire.MaxFramePayloadBytes {
			return wire.ErrFrameTooLarge
		}
		pm = &partialMedia{
			buf:       make([]byte, size),
			totalSize: size,
		}
		partials[push.DataID] = pm
	}
	if push.StartOffset < 0 || int(push.StartOffset)+len(push.Data) > len(pm.buf) {
		return errors.New("bakchat: media chunk offset out of bounds")
	}
	copy(pm.buf[push.StartOffset:], push.Data)
	if push.EndOffset >= pm.totalSize {
		delete(partials, push.DataID)
		parts := strings.SplitN(push.DataID, ":", 2)
		sess := "common"
		fileName := filepath.Base(push.DataID)
		if len(parts) == 2 {
			sess = parts[0]
			fileName = filepath.Base(parts[1])
		}
		h := md5.Sum([]byte(sess))
		sessHash := hex.EncodeToString(h[:])
		outDir := filepath.Join(
			e.dataDir,
			"shares",
			"data",
			"WeChatFiles",
			filepath.Base(ownerWxid),
			"BackupFiles",
			"native_v35",
			"media",
			sessHash,
		)
		if err := os.MkdirAll(outDir, 0o755); err != nil {
			return err
		}
		cleanBytes, _ := wire.UnwrapWxenEnvelope(pm.buf, 0)
		tmpPath := filepath.Join(outDir, "."+fileName+".tmp")
		finalPath := filepath.Join(outDir, fileName)
		if err := os.WriteFile(tmpPath, cleanBytes, 0o644); err != nil {
			return err
		}
		return os.Rename(tmpPath, finalPath)
	}
	return nil
}

func (e *Engine) flushJournal(ownerWxid string, acc *accountArchive) error {
	if e.dataDir == "" || ownerWxid == "" {
		return nil
	}
	acc.mu.RLock()
	for _, b := range acc.sessions {
		sort.Slice(b.messages, func(i, j int) bool {
			if b.messages[i].CreateTime != b.messages[j].CreateTime {
				return b.messages[i].CreateTime < b.messages[j].CreateTime
			}
			return b.messages[i].ID < b.messages[j].ID
		})
	}
	snapshot := struct {
		Wxid      string                 `json:"wxid"`
		UpdatedAt int64                  `json:"updated_at"`
		Sessions  []StoredSessionSummary `json:"sessions"`
	}{
		Wxid:      ownerWxid,
		UpdatedAt: time.Now().Unix(),
		Sessions:  make([]StoredSessionSummary, 0, len(acc.sessions)),
	}
	for _, b := range acc.sessions {
		snapshot.Sessions = append(snapshot.Sessions, b.summary)
	}
	acc.mu.RUnlock()

	journalDir := filepath.Join(e.dataDir, "native_journals")
	if err := os.MkdirAll(journalDir, 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(snapshot)
	if err != nil {
		return err
	}
	tmpFile := filepath.Join(journalDir, filepath.Base(ownerWxid)+".json.tmp")
	dstFile := filepath.Join(journalDir, filepath.Base(ownerWxid)+".json")
	if err := os.WriteFile(tmpFile, raw, 0o644); err != nil {
		return err
	}
	return os.Rename(tmpFile, dstFile)
}
