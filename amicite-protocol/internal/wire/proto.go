package wire

import (
	"bytes"
	"compress/zlib"
	"crypto/aes"
	"crypto/cipher"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
)

const (
	WireVarint  = 0
	WireFixed64 = 1
	WireBytes   = 2
	WireFixed32 = 5

	MaxFramePayloadBytes = 64 * 1024 * 1024 // 64 MiB hard cap against OOM

	// WeChat BakChat v3.5 command IDs
	CmdAuthenticateReq  int32 = 1
	CmdAuthenticateResp int32 = 2
	CmdBackupStartReq   int32 = 3
	CmdBackupStartResp  int32 = 4
	CmdBackupDataPush   int32 = 5
	CmdBackupDataResp   int32 = 6
	CmdBackupFinishReq  int32 = 7

	DataTypeChatProtobuf int32 = 1
	DataTypeMediaChunk   int32 = 2
)

var (
	ErrTruncatedVarint  = errors.New("wire: truncated protobuf varint")
	ErrVarintOverflow   = errors.New("wire: protobuf varint overflow")
	ErrTruncatedField   = errors.New("wire: truncated protobuf field")
	ErrFrameTooLarge    = errors.New("wire: frame exceeds 64 MiB limit")
	ErrInvalidHeader    = errors.New("wire: invalid bakchat frame header")
	ErrChecksumMismatch = errors.New("wire: bakchat frame CRC32 mismatch")
	ErrInvalidPadding   = errors.New("wire: invalid PKCS#7 padding")
)

type ProtoField struct {
	Number   uint32
	WireType uint8
	Varint   uint64
	Bytes    []byte
	Fixed32  uint32
	Fixed64  uint64
}

func AppendVarint(dst []byte, v uint64) []byte {
	for v >= 0x80 {
		dst = append(dst, byte(v)|0x80)
		v >>= 7
	}
	return append(dst, byte(v))
}

func AppendTag(dst []byte, fieldNum uint32, wireType uint8) []byte {
	return AppendVarint(dst, uint64(fieldNum)<<3|uint64(wireType&0x07))
}

func AppendUint64Field(dst []byte, fieldNum uint32, v uint64) []byte {
	dst = AppendTag(dst, fieldNum, WireVarint)
	return AppendVarint(dst, v)
}

func AppendInt32Field(dst []byte, fieldNum uint32, v int32) []byte {
	return AppendUint64Field(dst, fieldNum, uint64(uint32(v)))
}

func AppendBytesField(dst []byte, fieldNum uint32, b []byte) []byte {
	dst = AppendTag(dst, fieldNum, WireBytes)
	dst = AppendVarint(dst, uint64(len(b)))
	return append(dst, b...)
}

func AppendStringField(dst []byte, fieldNum uint32, s string) []byte {
	return AppendBytesField(dst, fieldNum, []byte(s))
}

func ConsumeVarint(b []byte) (uint64, int, error) {
	var val uint64
	var shift uint
	for i := 0; i < len(b); i++ {
		if i >= 10 {
			return 0, 0, ErrVarintOverflow
		}
		c := b[i]
		val |= uint64(c&0x7f) << shift
		if c < 0x80 {
			return val, i + 1, nil
		}
		shift += 7
	}
	return 0, 0, ErrTruncatedVarint
}

func DecodeFields(buf []byte) ([]ProtoField, error) {
	out := make([]ProtoField, 0, 8)
	offset := 0
	for offset < len(buf) {
		tag, n, err := ConsumeVarint(buf[offset:])
		if err != nil {
			return nil, err
		}
		offset += n
		fieldNum := uint32(tag >> 3)
		wireType := uint8(tag & 0x07)
		if fieldNum == 0 {
			return nil, fmt.Errorf("wire: illegal field number 0 at offset %d", offset)
		}
		switch wireType {
		case WireVarint:
			v, vn, err := ConsumeVarint(buf[offset:])
			if err != nil {
				return nil, err
			}
			offset += vn
			out = append(out, ProtoField{Number: fieldNum, WireType: wireType, Varint: v})
		case WireFixed64:
			if offset+8 > len(buf) {
				return nil, ErrTruncatedField
			}
			v := binary.LittleEndian.Uint64(buf[offset : offset+8])
			offset += 8
			out = append(out, ProtoField{Number: fieldNum, WireType: wireType, Fixed64: v})
		case WireBytes:
			length, ln, err := ConsumeVarint(buf[offset:])
			if err != nil {
				return nil, err
			}
			offset += ln
			if length > uint64(len(buf)-offset) {
				return nil, ErrTruncatedField
			}
			end := offset + int(length)
			cp := make([]byte, int(length))
			copy(cp, buf[offset:end])
			offset = end
			out = append(out, ProtoField{Number: fieldNum, WireType: wireType, Bytes: cp})
		case WireFixed32:
			if offset+4 > len(buf) {
				return nil, ErrTruncatedField
			}
			v := binary.LittleEndian.Uint32(buf[offset : offset+4])
			offset += 4
			out = append(out, ProtoField{Number: fieldNum, WireType: wireType, Fixed32: v})
		default:
			return nil, fmt.Errorf("wire: unsupported wireType %d on field %d", wireType, fieldNum)
		}
	}
	return out, nil
}

const (
	FrameMagic       uint32 = 0x414d424b // "AMBK"
	FrameHeaderBytes        = 24
	FrameFlagAES     uint16 = 1 << 0
	FrameFlagZlib    uint16 = 1 << 1
)

type Frame struct {
	Seq     uint32
	CmdID   int32
	Flags   uint16
	Payload []byte
}

func WriteFrame(w io.Writer, f Frame) error {
	if len(f.Payload) > MaxFramePayloadBytes {
		return ErrFrameTooLarge
	}
	var hdr [FrameHeaderBytes]byte
	binary.BigEndian.PutUint32(hdr[0:4], FrameMagic)
	binary.BigEndian.PutUint32(hdr[4:8], f.Seq)
	binary.BigEndian.PutUint32(hdr[8:12], uint32(f.CmdID))
	binary.BigEndian.PutUint16(hdr[12:14], f.Flags)
	binary.BigEndian.PutUint16(hdr[14:16], FrameHeaderBytes)
	binary.BigEndian.PutUint32(hdr[16:20], uint32(len(f.Payload)))
	binary.BigEndian.PutUint32(hdr[20:24], crc32.ChecksumIEEE(f.Payload))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(f.Payload) > 0 {
		_, err := w.Write(f.Payload)
		return err
	}
	return nil
}

func ReadFrame(r io.Reader) (Frame, error) {
	var hdr [FrameHeaderBytes]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return Frame{}, err
	}
	if binary.BigEndian.Uint32(hdr[0:4]) != FrameMagic {
		return Frame{}, ErrInvalidHeader
	}
	seq := binary.BigEndian.Uint32(hdr[4:8])
	cmdID := int32(binary.BigEndian.Uint32(hdr[8:12]))
	flags := binary.BigEndian.Uint16(hdr[12:14])
	hdrLen := binary.BigEndian.Uint16(hdr[14:16])
	if hdrLen != FrameHeaderBytes {
		return Frame{}, ErrInvalidHeader
	}
	bodyLen := binary.BigEndian.Uint32(hdr[16:20])
	expectedCRC := binary.BigEndian.Uint32(hdr[20:24])
	if bodyLen > MaxFramePayloadBytes {
		return Frame{}, ErrFrameTooLarge
	}
	payload := make([]byte, int(bodyLen))
	if bodyLen > 0 {
		if _, err := io.ReadFull(r, payload); err != nil {
			return Frame{}, err
		}
	}
	if crc32.ChecksumIEEE(payload) != expectedCRC {
		return Frame{}, ErrChecksumMismatch
	}
	return Frame{
		Seq:     seq,
		CmdID:   cmdID,
		Flags:   flags,
		Payload: payload,
	}, nil
}

func EncryptAESCBC(key, plain []byte) ([]byte, error) {
	if len(key) != 16 {
		return nil, fmt.Errorf("wire: AES-128 key must be 16 bytes, got %d", len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	padLen := aes.BlockSize - (len(plain) % aes.BlockSize)
	padded := make([]byte, len(plain)+padLen)
	copy(padded, plain)
	for i := len(plain); i < len(padded); i++ {
		padded[i] = byte(padLen)
	}
	out := make([]byte, len(padded))
	cipher.NewCBCEncrypter(block, key[:aes.BlockSize]).CryptBlocks(out, padded)
	return out, nil
}

func DecryptAESCBC(key, ciphertext []byte) ([]byte, error) {
	if len(key) != 16 {
		return nil, fmt.Errorf("wire: AES-128 key must be 16 bytes, got %d", len(key))
	}
	if len(ciphertext) == 0 || len(ciphertext)%aes.BlockSize != 0 {
		return nil, ErrInvalidPadding
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	plain := make([]byte, len(ciphertext))
	cipher.NewCBCDecrypter(block, key[:aes.BlockSize]).CryptBlocks(plain, ciphertext)
	padLen := int(plain[len(plain)-1])
	if padLen <= 0 || padLen > aes.BlockSize || padLen > len(plain) {
		return nil, ErrInvalidPadding
	}
	for i := len(plain) - padLen; i < len(plain); i++ {
		if plain[i] != byte(padLen) {
			return nil, ErrInvalidPadding
		}
	}
	return plain[:len(plain)-padLen], nil
}

func CompressZlib(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	zw := zlib.NewWriter(&buf)
	if _, err := zw.Write(raw); err != nil {
		_ = zw.Close()
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func DecompressZlib(compressed []byte) ([]byte, error) {
	zr, err := zlib.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	return io.ReadAll(io.LimitReader(zr, MaxFramePayloadBytes))
}

func SealPayload(sessionKey, plain []byte, compress bool) ([]byte, uint16, error) {
	data := plain
	var flags uint16
	var err error
	if compress && len(data) > 128 {
		data, err = CompressZlib(data)
		if err != nil {
			return nil, 0, err
		}
		flags |= FrameFlagZlib
	}
	if len(sessionKey) == 16 {
		data, err = EncryptAESCBC(sessionKey, data)
		if err != nil {
			return nil, 0, err
		}
		flags |= FrameFlagAES
	}
	return data, flags, nil
}

func OpenPayload(sessionKey, raw []byte, flags uint16) ([]byte, error) {
	data := raw
	var err error
	if flags&FrameFlagAES != 0 {
		data, err = DecryptAESCBC(sessionKey, data)
		if err != nil {
			return nil, err
		}
	}
	if flags&FrameFlagZlib != 0 {
		data, err = DecompressZlib(data)
		if err != nil {
			return nil, err
		}
	}
	return data, nil
}

type AuthenticatePacket struct {
	Step    int32
	ID      string
	Token   []byte
	Version int32
	Status  int32
}

func EncodeAuthenticatePacket(p AuthenticatePacket) []byte {
	var b []byte
	b = AppendInt32Field(b, 1, p.Step)
	b = AppendStringField(b, 2, p.ID)
	if len(p.Token) > 0 {
		b = AppendBytesField(b, 3, p.Token)
	}
	if p.Version != 0 {
		b = AppendInt32Field(b, 4, p.Version)
	}
	if p.Status != 0 {
		b = AppendInt32Field(b, 5, p.Status)
	}
	return b
}

func DecodeAuthenticatePacket(buf []byte) (AuthenticatePacket, error) {
	fields, err := DecodeFields(buf)
	if err != nil {
		return AuthenticatePacket{}, err
	}
	var p AuthenticatePacket
	for _, f := range fields {
		switch f.Number {
		case 1:
			p.Step = int32(f.Varint)
		case 2:
			p.ID = string(f.Bytes)
		case 3:
			p.Token = f.Bytes
		case 4:
			p.Version = int32(f.Varint)
		case 5:
			p.Status = int32(f.Varint)
		}
	}
	return p, nil
}

type BackupStartPacket struct {
	ID           string
	TotalSize    uint64
	SessionCount uint64
	MsgCount     uint64
	Status       int32
	TransferMode string
}

func EncodeBackupStartPacket(p BackupStartPacket) []byte {
	var b []byte
	if p.ID != "" {
		b = AppendStringField(b, 1, p.ID)
	}
	if p.TotalSize > 0 {
		b = AppendUint64Field(b, 2, p.TotalSize)
	}
	if p.SessionCount > 0 {
		b = AppendUint64Field(b, 3, p.SessionCount)
	}
	if p.MsgCount > 0 {
		b = AppendUint64Field(b, 4, p.MsgCount)
	}
	if p.Status != 0 {
		b = AppendInt32Field(b, 5, p.Status)
	}
	if p.TransferMode != "" {
		b = AppendStringField(b, 6, p.TransferMode)
	}
	return b
}

func DecodeBackupStartPacket(buf []byte) (BackupStartPacket, error) {
	fields, err := DecodeFields(buf)
	if err != nil {
		return BackupStartPacket{}, err
	}
	var p BackupStartPacket
	for _, f := range fields {
		switch f.Number {
		case 1:
			p.ID = string(f.Bytes)
		case 2:
			p.TotalSize = f.Varint
		case 3:
			p.SessionCount = f.Varint
		case 4:
			p.MsgCount = f.Varint
		case 5:
			p.Status = int32(f.Varint)
		case 6:
			p.TransferMode = string(f.Bytes)
		}
	}
	return p, nil
}

type DataPushPacket struct {
	DataID      string
	DataType    int32
	StartOffset int32
	EndOffset   int32
	TotalSize   int32
	Data        []byte
}

func EncodeDataPushPacket(p DataPushPacket) []byte {
	var b []byte
	b = AppendStringField(b, 1, p.DataID)
	b = AppendInt32Field(b, 2, p.DataType)
	b = AppendInt32Field(b, 3, p.StartOffset)
	b = AppendInt32Field(b, 4, p.EndOffset)
	b = AppendInt32Field(b, 5, p.TotalSize)
	if len(p.Data) > 0 {
		b = AppendBytesField(b, 6, p.Data)
	}
	return b
}

func DecodeDataPushPacket(buf []byte) (DataPushPacket, error) {
	fields, err := DecodeFields(buf)
	if err != nil {
		return DataPushPacket{}, err
	}
	var p DataPushPacket
	for _, f := range fields {
		switch f.Number {
		case 1:
			p.DataID = string(f.Bytes)
		case 2:
			p.DataType = int32(f.Varint)
		case 3:
			p.StartOffset = int32(f.Varint)
		case 4:
			p.EndOffset = int32(f.Varint)
		case 5:
			p.TotalSize = int32(f.Varint)
		case 6:
			p.Data = f.Bytes
		}
	}
	return p, nil
}

type DataRespPacket struct {
	DataID      string
	DataType    int32
	StartOffset int32
	EndOffset   int32
	Status      int32
}

func EncodeDataRespPacket(p DataRespPacket) []byte {
	var b []byte
	b = AppendStringField(b, 1, p.DataID)
	b = AppendInt32Field(b, 2, p.DataType)
	b = AppendInt32Field(b, 3, p.StartOffset)
	b = AppendInt32Field(b, 4, p.EndOffset)
	b = AppendInt32Field(b, 5, p.Status)
	return b
}

func DecodeDataRespPacket(buf []byte) (DataRespPacket, error) {
	fields, err := DecodeFields(buf)
	if err != nil {
		return DataRespPacket{}, err
	}
	var p DataRespPacket
	for _, f := range fields {
		switch f.Number {
		case 1:
			p.DataID = string(f.Bytes)
		case 2:
			p.DataType = int32(f.Varint)
		case 3:
			p.StartOffset = int32(f.Varint)
		case 4:
			p.EndOffset = int32(f.Varint)
		case 5:
			p.Status = int32(f.Varint)
		}
	}
	return p, nil
}

type BakChatMsgItem struct {
	MsgType      int32
	FromUserName string
	ToUserName   string
	Content      string
	ClientTime   int64
	MediaIDs     []string
	NewMsgID     uint64
	MsgSeq       uint64
}

func EncodeBakChatMsgItem(m BakChatMsgItem) []byte {
	var b []byte
	b = AppendInt32Field(b, 1, m.MsgType)
	b = AppendStringField(b, 2, m.FromUserName)
	b = AppendStringField(b, 3, m.ToUserName)
	b = AppendStringField(b, 4, m.Content)
	b = AppendUint64Field(b, 6, uint64(m.ClientTime))
	for _, mid := range m.MediaIDs {
		b = AppendStringField(b, 8, mid)
	}
	if m.NewMsgID > 0 {
		b = AppendUint64Field(b, 12, m.NewMsgID)
	}
	if m.MsgSeq > 0 {
		b = AppendUint64Field(b, 13, m.MsgSeq)
	}
	return b
}

func EncodeBakChatMsgList(items []BakChatMsgItem) []byte {
	var b []byte
	b = AppendUint64Field(b, 1, uint64(len(items)))
	for _, item := range items {
		b = AppendBytesField(b, 2, EncodeBakChatMsgItem(item))
	}
	return b
}

func DecodeBakChatMsgList(buf []byte) ([]BakChatMsgItem, error) {
	fields, err := DecodeFields(buf)
	if err != nil {
		return nil, err
	}
	items := make([]BakChatMsgItem, 0, len(fields))
	for _, f := range fields {
		if f.Number != 2 || f.WireType != WireBytes {
			continue
		}
		itemFields, err := DecodeFields(f.Bytes)
		if err != nil {
			return nil, err
		}
		var m BakChatMsgItem
		for _, sub := range itemFields {
			switch sub.Number {
			case 1:
				m.MsgType = int32(sub.Varint)
			case 2:
				m.FromUserName = string(sub.Bytes)
			case 3:
				m.ToUserName = string(sub.Bytes)
			case 4:
				m.Content = string(sub.Bytes)
			case 6:
				m.ClientTime = int64(sub.Varint)
			case 8:
				m.MediaIDs = append(m.MediaIDs, string(sub.Bytes))
			case 11, 12:
				if sub.Varint > 0 {
					m.NewMsgID = sub.Varint
				}
			case 13:
				m.MsgSeq = sub.Varint
			}
		}
		items = append(items, m)
	}
	return items, nil
}

func XorHex61Encode(s string) string {
	raw := []byte(s)
	xored := make([]byte, len(raw))
	for i, c := range raw {
		xored[i] = c ^ 0x61
	}
	return hex.EncodeToString(xored)
}

func XorHex61Decode(encoded string) (string, error) {
	raw, err := hex.DecodeString(encoded)
	if err != nil {
		return "", err
	}
	for i := range raw {
		raw[i] ^= 0x61
	}
	return string(raw), nil
}

var knownMediaMagics = []struct {
	sig    []byte
	offset int
}{
	{[]byte{0xFF, 0xD8, 0xFF}, 0},
	{[]byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A}, 0},
	{[]byte("GIF87a"), 0},
	{[]byte("GIF89a"), 0},
	{[]byte{0x02, '#', '!', 'S', 'I', 'L', 'K'}, 0},
	{[]byte("#!SILK_V3"), 0},
	{[]byte("%PDF-"), 0},
	{[]byte{'P', 'K', 0x03, 0x04}, 0},
	{[]byte("ftyp"), -4},
}

func UnwrapWxenEnvelope(data []byte, origSizeHint int) ([]byte, bool) {
	if len(data) < 12 || !bytes.Equal(data[:4], []byte("wxen")) {
		return data, false
	}
	n1 := int(binary.LittleEndian.Uint32(data[4:8]))
	minStart := 8 + n1
	if minStart < 8 || minStart >= len(data) {
		return data, false
	}
	maxStart := minStart + 512
	if maxStart > len(data) {
		maxStart = len(data)
	}
	if origSizeHint > 0 {
		exact := len(data) - origSizeHint
		if exact >= minStart && exact <= maxStart {
			return data[exact:], true
		}
	}
	window := data[minStart:maxStart]
	for _, m := range knownMediaMagics {
		idx := bytes.Index(window, m.sig)
		if idx >= 0 {
			realStart := minStart + idx + m.offset
			if realStart >= minStart && realStart < len(data) {
				return data[realStart:], true
			}
		}
	}
	return data[minStart:], true
}
