package xwechat

import (
	"testing"

	"amicite-protocol/internal/signer"
)

func TestParseStructuredMessageXML(t *testing.T) {
	// Revoke sysmsg
	rev := signer.ArchiveMessage{
		MsgType: 10000,
		Content: `<?xml version="1.0"?><sysmsg type="revokemsg"><revokemsg><content>"Alice" 撤回了一条消息</content><revoketime>0</revoketime></revokemsg></sysmsg>`,
	}
	parseStructuredMessageXML(&rev)
	if rev.Content != `"Alice" 撤回了一条消息` {
		t.Fatalf("revoke got %q", rev.Content)
	}

	// VoIP video & voice calls
	voipVideo := signer.ArchiveMessage{
		MsgType: 50,
		Content: `<voipmsg type="VoIPBubbleMsg"><VoIPBubbleMsg><msg><![CDATA[通话时长 11:32]]></msg><room_type>0</room_type></VoIPBubbleMsg></voipmsg>`,
	}
	parseStructuredMessageXML(&voipVideo)
	if voipVideo.Content != "[视频通话] 通话时长 11:32" {
		t.Fatalf("voip video got %q", voipVideo.Content)
	}

	voipVoice := signer.ArchiveMessage{
		MsgType: 50,
		Content: `<voipmsg type="VoIPBubbleMsg"><VoIPBubbleMsg><msg><![CDATA[对方已取消]]></msg><room_type>1</room_type></VoIPBubbleMsg></voipmsg>`,
	}
	parseStructuredMessageXML(&voipVoice)
	if voipVoice.Content != "[语音通话] 对方已取消" {
		t.Fatalf("voip voice got %q", voipVoice.Content)
	}

	// Merged forward (type 19) with multiline recorditem
	mf := signer.ArchiveMessage{
		MsgType: 49,
		Content: `<msg><appmsg><title>Alice和Bob的聊天记录</title><des>Alice: 你好&#x0A;Bob: 收到</des><type>19</type><recorditem><![CDATA[<recordinfo><datalist><dataitem datatype="1"><sourcename>Alice</sourcename><datadesc>你好</datadesc></dataitem><dataitem datatype="2"><sourcename>Bob</sourcename></dataitem></datalist></recordinfo>]]></recorditem></appmsg></msg>`,
	}
	parseStructuredMessageXML(&mf)
	if mf.SubType != "link" || mf.LinkTitle != "Alice和Bob的聊天记录" || mf.LinkDesc != "Alice: 你好\nBob: [图片]" || mf.Content != "[聊天记录] Alice和Bob的聊天记录" {
		t.Fatalf("merged forward got sub=%q title=%q desc=%q content=%q", mf.SubType, mf.LinkTitle, mf.LinkDesc, mf.Content)
	}

	// Quote reply (type 57)
	qt := signer.ArchiveMessage{
		MsgType: 49,
		Content: `<msg><appmsg><title>好的收到</title><type>57</type><refermsg><type>3</type><displayname>Bob</displayname><content>&lt;msg&gt;&lt;img /&gt;&lt;/msg&gt;</content></refermsg></appmsg></msg>`,
	}
	parseStructuredMessageXML(&qt)
	if qt.SubType != "quote" || qt.Content != "好的收到" || qt.QuoteSender != "Bob" || qt.QuoteContent != "[图片]" {
		t.Fatalf("quote got sub=%q content=%q sender=%q ref=%q", qt.SubType, qt.Content, qt.QuoteSender, qt.QuoteContent)
	}

	// Voice duration
	v := signer.ArchiveMessage{
		MsgType: 34,
		Content: `<msg><voicemsg endflag="1" voicelength="6080" /></msg>`,
	}
	parseStructuredMessageXML(&v)
	if v.Content != "[语音]" || v.Duration != 6 {
		t.Fatalf("voice got content=%q dur=%d", v.Content, v.Duration)
	}

	// Emoji cdnurl
	em := signer.ArchiveMessage{
		MsgType: 47,
		Content: `<msg><emoji cdnurl="https://example.invalid/emoji?m=abc&amp;ef=1" width="512" height="512" /></msg>`,
	}
	parseStructuredMessageXML(&em)
	if em.Content != "[动画表情]" || em.MediaURL != "https://example.invalid/emoji?m=abc&ef=1" || em.MediaWidth != 512 {
		t.Fatalf("emoji got content=%q url=%q w=%d", em.Content, em.MediaURL, em.MediaWidth)
	}

	// Transfer (type 2000)
	tr := signer.ArchiveMessage{
		MsgType: 49,
		Content: `<msg><appmsg><type>2000</type><wcpayinfo><paysubtype>3</paysubtype><feedesc>￥88.00</feedesc></wcpayinfo></appmsg></msg>`,
	}
	parseStructuredMessageXML(&tr)
	if tr.SubType != "transfer" || tr.Amount != "￥88.00" || tr.TransferStatus != "已收款" {
		t.Fatalf("transfer got sub=%q amt=%q status=%q", tr.SubType, tr.Amount, tr.TransferStatus)
	}

	// Location (type 48)
	loc := signer.ArchiveMessage{
		MsgType: 48,
		Content: `<msg><location x="31.2304" y="121.4737" label="上海市中心" poiname="人民广场" /></msg>`,
	}
	parseStructuredMessageXML(&loc)
	if loc.Content != "[位置] 人民广场" || loc.LocationLat == nil || *loc.LocationLat != 31.2304 {
		t.Fatalf("location got content=%q lat=%v", loc.Content, loc.LocationLat)
	}

	// Session preview formatting
	if got := formatSessionPreview(50, `<voipmsg><VoIPBubbleMsg><msg>通话时长 01:20</msg><room_type>1</room_type></VoIPBubbleMsg></voipmsg>`); got != "[语音通话] 通话时长 01:20" {
		t.Fatalf("preview voip got %q", got)
	}
}
