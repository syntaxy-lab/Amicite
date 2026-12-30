package bakchat

import (
	"bytes"
	"crypto/md5"
	"encoding/binary"
	"encoding/hex"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"amicite-protocol/internal/wire"
)

func TestBakChatV35EndToEndStreamingAndWxenUnwrap(t *testing.T) {
	tmpDir := t.TempDir()
	engine := NewEngine(tmpDir)
	if err := engine.Start("127.0.0.1:0", "127.0.0.1:0"); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer engine.Close()

	sessionKey := []byte("0123456789abcdef") // 16-byte AES-128
	clientHello := []byte("phone_hello_tok!")
	serverAck := []byte("server_ack_tok!!")
	ownerWxid := "wxid_owner_test"

	engine.RegisterTicket(BackupSessionTicket{
		ID:          "bak_session_01",
		Wxid:        ownerWxid,
		SessionKey:  sessionKey,
		ClientHello: clientHello,
		ServerAck:   serverAck,
		ExpiresAt:   time.Now().Add(5 * time.Minute),
	})

	// 1. Verify UDP discovery responder
	udpConn, err := net.Dial("udp", engine.UDPAddr())
	if err != nil {
		t.Fatalf("Dial UDP failed: %v", err)
	}
	defer udpConn.Close()
	_ = udpConn.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := udpConn.Write([]byte("AMICITE_DISCOVER:bak_session_01")); err != nil {
		t.Fatalf("UDP write failed: %v", err)
	}
	udpBuf := make([]byte, 512)
	un, err := udpConn.Read(udpBuf)
	if err != nil {
		t.Fatalf("UDP read failed: %v", err)
	}
	if !strings.Contains(string(udpBuf[:un]), `"service":"amicite-protocol"`) {
		t.Fatalf("unexpected UDP discovery payload: %s", string(udpBuf[:un]))
	}

	// 2. Connect TCP and perform mutual AES-128-CBC handshake
	conn, err := net.DialTimeout("tcp", engine.TCPAddr(), 2*time.Second)
	if err != nil {
		t.Fatalf("Dial TCP failed: %v", err)
	}
	defer conn.Close()

	sendEncrypted := func(seq uint32, cmd int32, plain []byte, compress bool) wire.Frame {
		t.Helper()
		sealed, flags, err := wire.SealPayload(sessionKey, plain, compress)
		if err != nil {
			t.Fatalf("SealPayload failed: %v", err)
		}
		if err := wire.WriteFrame(conn, wire.Frame{
			Seq:     seq,
			CmdID:   cmd,
			Flags:   flags,
			Payload: sealed,
		}); err != nil {
			t.Fatalf("WriteFrame failed: %v", err)
		}
		resp, err := wire.ReadFrame(conn)
		if err != nil {
			t.Fatalf("ReadFrame failed: %v", err)
		}
		return resp
	}

	authReq := wire.EncodeAuthenticatePacket(wire.AuthenticatePacket{
		Step:    1,
		ID:      "bak_session_01",
		Token:   clientHello,
		Version: 35,
	})
	authRespFrame := sendEncrypted(1, wire.CmdAuthenticateReq, authReq, false)
	if authRespFrame.CmdID != wire.CmdAuthenticateResp {
		t.Fatalf("expected CmdAuthenticateResp, got %d", authRespFrame.CmdID)
	}
	authRespPlain, err := wire.OpenPayload(sessionKey, authRespFrame.Payload, authRespFrame.Flags)
	if err != nil {
		t.Fatalf("OpenPayload authResp failed: %v", err)
	}
	authResp, err := wire.DecodeAuthenticatePacket(authRespPlain)
	if err != nil || !bytes.Equal(authResp.Token, serverAck) {
		t.Fatalf("mutual auth token mismatch: err=%v got=%x", err, authResp.Token)
	}

	// 3. Send BackupStart
	startReq := wire.EncodeBackupStartPacket(wire.BackupStartPacket{
		ID:           "bak_session_01",
		TotalSize:    4096,
		SessionCount: 2,
		MsgCount:     3,
	})
	startRespFrame := sendEncrypted(2, wire.CmdBackupStartReq, startReq, false)
	if startRespFrame.CmdID != wire.CmdBackupStartResp {
		t.Fatalf("expected CmdBackupStartResp, got %d", startRespFrame.CmdID)
	}

	// 4. Push compressed + encrypted Protobuf chat batch (1 direct chat + 1 group chat)
	msgBatch := wire.EncodeBakChatMsgList([]wire.BakChatMsgItem{
		{
			MsgType:      1,
			FromUserName: "wxid_friend_alice",
			ToUserName:   ownerWxid,
			Content:      "你好，这是通过原生 BakChat v3.5 直传的第一条消息",
			ClientTime:   1798550100,
			NewMsgID:     990001,
		},
		{
			MsgType:      3,
			FromUserName: ownerWxid,
			ToUserName:   "wxid_friend_alice",
			Content:      "[图片]",
			ClientTime:   1798550200,
			MediaIDs:     []string{"photo_01.png"},
			NewMsgID:     990002,
		},
		{
			MsgType:      1,
			FromUserName: "888888@chatroom",
			ToUserName:   ownerWxid,
			Content:      "wxid_group_bob:\n群聊流式直写零双倍落盘测试",
			ClientTime:   1798550300,
			NewMsgID:     990003,
		},
	})
	pushChat := wire.EncodeDataPushPacket(wire.DataPushPacket{
		DataID:      "chat_batch_01",
		DataType:    wire.DataTypeChatProtobuf,
		StartOffset: 0,
		EndOffset:   int32(len(msgBatch)),
		TotalSize:   int32(len(msgBatch)),
		Data:        msgBatch,
	})
	chatResp := sendEncrypted(3, wire.CmdBackupDataPush, pushChat, true)
	if chatResp.CmdID != wire.CmdBackupDataResp {
		t.Fatalf("expected CmdBackupDataResp, got %d", chatResp.CmdID)
	}

	// 5. Push a wxen-wrapped PNG image in 2 chunks and verify automatic unwrap + atomic write
	pngRaw := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xAA, 0xBB, 0xCC, 0xDD}
	var wxenHdr [16]byte
	copy(wxenHdr[0:4], []byte("wxen"))
	binary.LittleEndian.PutUint32(wxenHdr[4:8], 4) // n1=4 -> minStart=12, pad=4
	wxenWrapped := append(wxenHdr[:], pngRaw...)
	mid := len(wxenWrapped) / 2

	for i, part := range [][]byte{wxenWrapped[:mid], wxenWrapped[mid:]} {
		startOff := 0
		if i == 1 {
			startOff = mid
		}
		endOff := startOff + len(part)
		mediaPush := wire.EncodeDataPushPacket(wire.DataPushPacket{
			DataID:      "wxid_friend_alice:photo_01.png",
			DataType:    wire.DataTypeMediaChunk,
			StartOffset: int32(startOff),
			EndOffset:   int32(endOff),
			TotalSize:   int32(len(wxenWrapped)),
			Data:        part,
		})
		_ = sendEncrypted(uint32(4+i), wire.CmdBackupDataPush, mediaPush, false)
	}

	// 6. Send BackupFinish
	finishPayload, finishFlags, err := wire.SealPayload(sessionKey, []byte{}, false)
	if err != nil {
		t.Fatalf("Seal finish failed: %v", err)
	}
	if err := wire.WriteFrame(conn, wire.Frame{
		Seq:     6,
		CmdID:   wire.CmdBackupFinishReq,
		Flags:   finishFlags,
		Payload: finishPayload,
	}); err != nil {
		t.Fatalf("Write finish failed: %v", err)
	}
	_ = conn.Close()

	// Wait briefly for server goroutine to finalize journal & progress
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		prog, ok := engine.GetProgress(ownerWxid)
		if ok && prog.BackupStatus == 100 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	prog, ok := engine.GetProgress(ownerWxid)
	if !ok || prog.BackupStatus != 100 || !prog.HaveChat {
		t.Fatalf("expected backup_status=100 have_chat=true, got %+v", prog)
	}

	sessions := engine.ListSessions(ownerWxid)
	if len(sessions) != 2 {
		t.Fatalf("expected 2 sessions, got %d", len(sessions))
	}
	groupMsgs, groupTotal := engine.QueryMessages(ownerWxid, "888888@chatroom", 1, 20)
	if groupTotal != 1 || groupMsgs[0].Speak != "wxid_group_bob" || groupMsgs[0].Content != "群聊流式直写零双倍落盘测试" {
		t.Fatalf("unexpected group message parse: %+v", groupMsgs)
	}

	h := md5.Sum([]byte("wxid_friend_alice"))
	sessHash := hex.EncodeToString(h[:])
	savedMedia := filepath.Join(tmpDir, "shares", "data", "WeChatFiles", ownerWxid, "BackupFiles", "native_v35", "media", sessHash, "photo_01.png")
	gotMedia, err := os.ReadFile(savedMedia)
	if err != nil {
		t.Fatalf("expected unwrapped media file at %s: %v", savedMedia, err)
	}
	if !bytes.Equal(gotMedia, pngRaw) {
		t.Fatalf("expected stripped PNG bytes %x, got %x", pngRaw, gotMedia)
	}

	// Verify XorHex61 compatibility round-trip
	enc := wire.XorHex61Encode("兰言原生协议测试 2026")
	dec, err := wire.XorHex61Decode(enc)
	if err != nil || dec != "兰言原生协议测试 2026" {
		t.Fatalf("XorHex61 roundtrip failed: dec=%q err=%v", dec, err)
	}
}
