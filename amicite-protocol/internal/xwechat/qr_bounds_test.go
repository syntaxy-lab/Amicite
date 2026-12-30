package xwechat

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/draw"
	"image/jpeg"
	"image/png"
	"strings"
	"testing"
)

func buildRealisticVersion5QR(modPx, padPx int) *image.RGBA {
	const modules = 37
	size := modules*modPx + padPx*2
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	// Slightly greyish background & dark-grey modules to simulate raw protocol JPEG haze
	bg := color.RGBA{R: 244, G: 244, B: 244, A: 255}
	fg := color.RGBA{R: 58, G: 58, B: 58, A: 255}
	draw.Draw(img, img.Bounds(), &image.Uniform{C: bg}, image.Point{}, draw.Src)

	setMod := func(mx, my int) {
		x0 := padPx + mx*modPx
		y0 := padPx + my*modPx
		for dy := 0; dy < modPx; dy++ {
			for dx := 0; dx < modPx; dx++ {
				img.SetRGBA(x0+dx, y0+dy, fg)
			}
		}
	}

	drawFinder := func(ox, oy int) {
		for ry := 0; ry < 7; ry++ {
			for rx := 0; rx < 7; rx++ {
				isOuter := rx == 0 || rx == 6 || ry == 0 || ry == 6
				isInner := rx >= 2 && rx <= 4 && ry >= 2 && ry <= 4
				if isOuter || isInner {
					setMod(ox+rx, oy+ry)
				}
			}
		}
	}

	// Three standard 7x7 finder patterns at (0,0), (30,0), (0,30)
	// Note: outer row 0 and col 0 intentionally have fewer transitions (< 14) than interior data rows!
	drawFinder(0, 0)
	drawFinder(modules-7, 0)
	drawFinder(0, modules-7)

	// Timing & dense interior data modules
	for i := 8; i < modules-8; i++ {
		if i%2 == 0 {
			setMod(i, 6)
			setMod(6, i)
		}
	}
	for my := 8; my < modules-1; my++ {
		for mx := 8; mx < modules-1; mx++ {
			if (mx*7+my*13+mx*my)%3 == 0 {
				setMod(mx, my)
			}
		}
	}
	return img
}

func measureOuterFinderBarThickness(img image.Image) (topBar, leftBar, rightBar, bottomBar, quietTop, quietLeft int) {
	b := img.Bounds()
	w, h := b.Dx(), b.Dy()
	isBlack := func(x, y int) bool {
		r, g, bl, _ := img.At(b.Min.X+x, b.Min.Y+y).RGBA()
		return r == 0 && g == 0 && bl == 0
	}

	minX, minY, maxX, maxY := w, h, 0, 0
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			if isBlack(x, y) {
				if x < minX {
					minX = x
				}
				if y < minY {
					minY = y
				}
				if x > maxX {
					maxX = x
				}
				if y > maxY {
					maxY = y
				}
			}
		}
	}
	quietLeft = minX
	quietTop = minY

	// Measure top outer black bar of TL finder at x = minX + 15
	probeX := minX + 15
	for y := minY; y <= maxY && isBlack(probeX, y); y++ {
		topBar++
	}
	// Measure left outer black bar of TL finder at y = minY + 15
	probeY := minY + 15
	for x := minX; x <= maxX && isBlack(x, probeY); x++ {
		leftBar++
	}
	// Measure right outer black bar of TR finder at y = minY + 15
	for x := maxX; x >= minX && isBlack(x, probeY); x-- {
		rightBar++
	}
	// Measure bottom outer black bar of BL finder at x = minX + 15
	for y := maxY; y >= minY && isBlack(probeX, y); y-- {
		bottomBar++
	}
	return
}

func TestEnhanceQRDataURIPreservesAllFourFinderBordersLosslessly(t *testing.T) {
	rawImg := buildRealisticVersion5QR(5, 10) // 5px/module -> after 2x upscale = 10px/module
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, rawImg, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("jpeg encode: %v", err)
	}
	rawURI := "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(jpgBuf.Bytes())

	outURI := EnhanceQRDataURI(rawURI)
	if !strings.HasPrefix(outURI, "data:image/png;base64,") {
		t.Fatalf("expected png data URI, got prefix: %.32s", outURI)
	}
	pngBytes, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(outURI, "data:image/png;base64,"))
	if err != nil {
		t.Fatalf("base64 decode: %v", err)
	}
	decoded, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("png decode: %v", err)
	}

	topBar, leftBar, rightBar, bottomBar, quietTop, quietLeft := measureOuterFinderBarThickness(decoded)
	// Expected 1 module = 5px * 2 = 10px (allow +/-1px for JPEG DCT boundary rounding, NEVER 3px or 4px clipped!)
	for name, val := range map[string]int{
		"topBar":    topBar,
		"leftBar":   leftBar,
		"rightBar":  rightBar,
		"bottomBar": bottomBar,
	} {
		if val < 9 || val > 11 {
			t.Fatalf("%s was clipped or distorted: got %d px, want 10 px (+/-1)", name, val)
		}
	}
	if quietTop < 32 || quietLeft < 32 {
		t.Fatalf("expected >= 32px ISO quiet zone after 2x scale, got top=%d left=%d", quietTop, quietLeft)
	}

	// Also verify FindQRCodeBounds inside a wide window screenshot preserves all 4 borders!
	win := image.NewRGBA(image.Rect(0, 0, 640, 480))
	draw.Draw(win, win.Bounds(), &image.Uniform{C: color.RGBA{R: 250, G: 250, B: 250, A: 255}}, image.Point{}, draw.Src)
	draw.Draw(win, image.Rect(180, 110, 180+rawImg.Bounds().Dx(), 110+rawImg.Bounds().Dy()), rawImg, image.Point{}, draw.Src)

	winURI, ok := ExtractCrispQRDataURI(win)
	if !ok {
		t.Fatalf("ExtractCrispQRDataURI failed on window canvas")
	}
	winBytes, _ := base64.StdEncoding.DecodeString(strings.TrimPrefix(winURI, "data:image/png;base64,"))
	winDecoded, err := png.Decode(bytes.NewReader(winBytes))
	if err != nil {
		t.Fatalf("png decode win: %v", err)
	}
	wTop, wLeft, wRight, wBottom, _, _ := measureOuterFinderBarThickness(winDecoded)
	for name, val := range map[string]int{
		"winTopBar":    wTop,
		"winLeftBar":   wLeft,
		"winRightBar":  wRight,
		"winBottomBar": wBottom,
	} {
		if val < 9 || val > 11 {
			t.Fatalf("%s was clipped in window mode: got %d px, want 10 px (+/-1)", name, val)
		}
	}
}
