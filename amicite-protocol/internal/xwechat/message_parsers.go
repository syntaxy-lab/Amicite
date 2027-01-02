package xwechat

import (
	"html"
	"math"
	"regexp"
	"strconv"
	"strings"

	"amicite-protocol/internal/signer"
)

var (
	reXMLStrip = regexp.MustCompile(`(?s)<[^>]+>`)
	reDataItem = regexp.MustCompile(`(?is)<dataitem\b[^>]*>(.*?)</dataitem>`)
	rePatVar   = regexp.MustCompile(`\$\{[^}]+\}`)
)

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

func stripXMLTags(s string) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return ""
	}
	cleaned := reXMLStrip.ReplaceAllString(s, "")
	cleaned = html.UnescapeString(cleaned)
	return strings.TrimSpace(cleaned)
}

func parsePositiveInt(s string) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

func parsePositiveInt64(s string) int64 {
	n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64)
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

func parseVoIPContent(xmlStr string) string {
	bubble := extractXMLTag(xmlStr, "VoIPBubbleMsg")
	src := bubble
	if src == "" {
		src = xmlStr
	}
	msgText := extractXMLTag(src, "msg")
	roomType := strings.TrimSpace(extractXMLTag(src, "room_type"))
	prefix := "[音视频通话]"
	switch roomType {
	case "0":
		prefix = "[视频通话]"
	case "1":
		prefix = "[语音通话]"
	}
	if msgText != "" {
		return prefix + " " + msgText
	}
	return prefix
}

func parseSysMsgContent(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	lower := strings.ToLower(s)
	if strings.Contains(lower, "<revokemsg") {
		rev := extractXMLTag(s, "revokemsg")
		if rev == "" {
			rev = s
		}
		if txt := firstNonEmpty(extractXMLTag(rev, "replacemsg"), extractXMLTag(rev, "content")); txt != "" {
			return txt
		}
	}
	if strings.Contains(lower, "<pat") {
		if tpl := extractXMLTag(s, "template"); tpl != "" {
			cleaned := strings.TrimSpace(rePatVar.ReplaceAllString(tpl, ""))
			if cleaned != "" {
				return cleaned
			}
		}
	}
	if strings.HasPrefix(s, "<?xml") || strings.HasPrefix(lower, "<sysmsg") {
		if txt := firstNonEmpty(
			extractXMLTag(s, "replacemsg"),
			extractXMLTag(s, "content"),
			extractXMLTag(s, "plain"),
			extractXMLTag(s, "template"),
		); txt != "" {
			return stripXMLTags(txt)
		}
		if stripped := stripXMLTags(s); stripped != "" {
			return stripped
		}
	}
	if strings.Contains(s, "<_wc_custom_link_") || strings.Contains(lower, "<a ") {
		if stripped := stripXMLTags(s); stripped != "" {
			return stripped
		}
	}
	return s
}

func parseRecordItemDesc(xmlStr string) string {
	rec := extractXMLTag(xmlStr, "recorditem")
	if rec == "" {
		return ""
	}
	matches := reDataItem.FindAllStringSubmatch(rec, 30)
	if len(matches) == 0 {
		return ""
	}
	var lines []string
	for _, m := range matches {
		item := m[1]
		sender := extractXMLTag(item, "sourcename")
		desc := extractXMLTag(item, "datadesc")
		if desc == "" {
			dt := extractXMLAttr(m[0], "datatype")
			switch dt {
			case "2":
				desc = "[图片]"
			case "3":
				desc = "[语音]"
			case "4":
				desc = "[视频]"
			case "8":
				if t := extractXMLTag(item, "datatitle"); t != "" {
					desc = "[文件] " + t
				} else {
					desc = "[文件]"
				}
			case "17":
				if t := extractXMLTag(item, "datatitle"); t != "" {
					desc = "[聊天记录] " + t
				} else {
					desc = "[聊天记录]"
				}
			default:
				desc = extractXMLTag(item, "datatitle")
			}
		}
		if desc == "" {
			continue
		}
		if sender != "" {
			lines = append(lines, sender+": "+desc)
		} else {
			lines = append(lines, desc)
		}
	}
	return strings.Join(lines, "\n")
}

func formatTransferStatus(code string) string {
	switch strings.TrimSpace(code) {
	case "1", "8":
		return "待收款"
	case "3":
		return "已收款"
	case "4":
		return "已退还"
	case "5":
		return "已过期"
	default:
		return ""
	}
}

func formatSessionPreview(msgType int32, cleanContent string) string {
	switch msgType {
	case 3:
		return "[图片]"
	case 34:
		return "[语音]"
	case 43:
		return "[视频]"
	case 47:
		return "[动画表情]"
	case 48:
		label := firstNonEmpty(extractXMLAttr(cleanContent, "poiname"), extractXMLAttr(cleanContent, "label"))
		if label != "" {
			return truncateRunes("[位置] "+label, 80)
		}
		return "[位置]"
	case 50:
		return truncateRunes(parseVoIPContent(cleanContent), 80)
	case 10000, 10002:
		return truncateRunes(parseSysMsgContent(cleanContent), 80)
	case 49:
		appType := parsePositiveInt(extractXMLTag(cleanContent, "type"))
		title := extractXMLTag(cleanContent, "title")
		if appType == 19 {
			return truncateRunes("[聊天记录] "+firstNonEmpty(title, "聊天记录"), 80)
		}
		if title != "" {
			return truncateRunes(title, 80)
		}
		return "[链接/文件]"
	}
	return truncateRunes(cleanContent, 80)
}

// parseStructuredMessageXML normalizes WeChat 4.x XML payloads (images/voice/video metadata,
// emojis, locations, VoIP calls, revoke/pat sysmsg, merged forward records, quotes, links,
// files, miniprograms, finder feeds, transfers, and red packets) into ArchiveMessage fields.
func parseStructuredMessageXML(msg *signer.ArchiveMessage) {
	xmlContent := msg.Content
	switch msg.MsgType {
	case 3:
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
		msg.Content = "[语音]"

	case 43:
		if sec := parsePositiveInt(extractXMLAttr(xmlContent, "playlength")); sec > 0 {
			msg.Duration = sec
		}
		msg.MediaWidth = parsePositiveInt(extractXMLAttr(xmlContent, "cdnthumbwidth"))
		msg.MediaHeight = parsePositiveInt(extractXMLAttr(xmlContent, "cdnthumbheight"))
		msg.Content = "[视频]"

	case 47:
		cdnURL := firstNonEmpty(
			extractXMLAttr(xmlContent, "cdnurl"),
			extractXMLAttr(xmlContent, "thumburl"),
			extractXMLAttr(xmlContent, "externurl"),
		)
		if strings.HasPrefix(cdnURL, "http://") || strings.HasPrefix(cdnURL, "https://") {
			msg.MediaURL = cdnURL
		}
		msg.MediaWidth = parsePositiveInt(extractXMLAttr(xmlContent, "width"))
		msg.MediaHeight = parsePositiveInt(extractXMLAttr(xmlContent, "height"))
		msg.Content = "[动画表情]"

	case 48:
		label := extractXMLAttr(xmlContent, "label")
		poiname := extractXMLAttr(xmlContent, "poiname")
		msg.LocationLabel = firstNonEmpty(poiname, label)
		msg.LocationAddress = label
		if lat, err := strconv.ParseFloat(extractXMLAttr(xmlContent, "x"), 64); err == nil {
			msg.LocationLat = &lat
		}
		if lng, err := strconv.ParseFloat(extractXMLAttr(xmlContent, "y"), 64); err == nil {
			msg.LocationLng = &lng
		}
		if msg.LocationLabel != "" {
			msg.Content = "[位置] " + msg.LocationLabel
		} else {
			msg.Content = "[位置]"
		}

	case 50:
		msg.Content = parseVoIPContent(xmlContent)

	case 10000, 10002:
		msg.Content = parseSysMsgContent(xmlContent)

	case 49:
		appType := parsePositiveInt(extractXMLTag(xmlContent, "type"))
		title := extractXMLTag(xmlContent, "title")
		desc := extractXMLTag(xmlContent, "des")
		linkURL := extractXMLTag(xmlContent, "url")
		srcName := firstNonEmpty(extractXMLTag(xmlContent, "sourcedisplayname"), extractXMLTag(xmlContent, "appname"))
		switch appType {
		case 57:
			msg.SubType = "quote"
			msg.Content = firstNonEmpty(title, desc, "[引用消息]")
			referXML := extractXMLTag(xmlContent, "refermsg")
			if referXML != "" {
				msg.QuoteSender = extractXMLTag(referXML, "displayname")
				refType := parsePositiveInt(extractXMLTag(referXML, "type"))
				refContent := extractXMLTag(referXML, "content")
				switch refType {
				case 3:
					refContent = "[图片]"
				case 34:
					refContent = "[语音]"
				case 43:
					refContent = "[视频]"
				case 47:
					refContent = "[动画表情]"
				case 48:
					refContent = "[位置]"
				case 49:
					if rt := extractXMLTag(refContent, "title"); rt != "" {
						refContent = rt
					}
				}
				msg.QuoteContent = truncateRunes(refContent, 200)
			}

		case 19:
			msg.SubType = "link"
			msg.LinkTitle = firstNonEmpty(title, "聊天记录")
			fullDesc := parseRecordItemDesc(xmlContent)
			if fullDesc == "" {
				fullDesc = desc
			}
			if fullDesc != "" {
				r := []rune(fullDesc)
				if len(r) > 2000 {
					fullDesc = string(r[:2000]) + "..."
				}
				msg.LinkDesc = fullDesc
			}
			msg.Content = "[聊天记录] " + msg.LinkTitle

		case 6:
			msg.SubType = "file"
			msg.FileName = firstNonEmpty(title, "未命名文件")
			msg.FileSize = parsePositiveInt64(extractXMLTag(xmlContent, "totallen"))
			msg.FileExt = extractXMLTag(xmlContent, "fileext")
			msg.Content = "[文件] " + msg.FileName

		case 4, 5:
			msg.SubType = "link"
			msg.LinkTitle = firstNonEmpty(title, "链接消息")
			msg.LinkDesc = desc
			msg.LinkURL = linkURL
			msg.LinkSource = srcName
			msg.Content = "[链接] " + msg.LinkTitle

		case 33, 36:
			msg.SubType = "miniprogram"
			msg.LinkTitle = firstNonEmpty(title, desc, "小程序")
			if desc != "" && desc != msg.LinkTitle {
				msg.LinkDesc = desc
			}
			msg.LinkURL = linkURL
			msg.LinkSource = srcName
			msg.Content = "[小程序] " + msg.LinkTitle

		case 51:
			msg.SubType = "link"
			nick := extractXMLTag(xmlContent, "nickname")
			fdesc := extractXMLTag(xmlContent, "desc")
			msg.LinkTitle = firstNonEmpty(nick, title, "视频号动态")
			msg.LinkDesc = firstNonEmpty(fdesc, desc)
			msg.LinkSource = "微信视频号"
			msg.Content = "[视频号] " + msg.LinkTitle

		case 53:
			msg.Content = firstNonEmpty(title, desc, "[接龙]")

		case 2000:
			msg.SubType = "transfer"
			amt := extractXMLTag(xmlContent, "feedesc")
			msg.Amount = amt
			msg.TransferStatus = formatTransferStatus(extractXMLTag(xmlContent, "paysubtype"))
			if amt != "" {
				msg.Content = "[微信转账] " + amt
			} else {
				msg.Content = "[微信转账]"
			}

		case 2001:
			msg.SubType = "redpacket"
			memo := firstNonEmpty(extractXMLTag(xmlContent, "pay_memo"), extractXMLTag(xmlContent, "sendertitle"), desc, title, "恭喜发财，大吉大利")
			msg.Content = "[微信红包] " + memo

		default:
			if title != "" {
				msg.Content = title
			} else if desc != "" {
				msg.Content = desc
			}
		}
	}
}
