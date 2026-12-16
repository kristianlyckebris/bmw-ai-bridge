package e2e

import (
	"strings"
	"testing"

	"github.com/playwright-community/playwright-go"
)

// The Appearance panel changes surfaces and the accent colour only. It is stored in localStorage and
// must never touch the status colours that carry safety meaning.

const statusColoursJS = `() => {
  const cs = getComputedStyle(document.documentElement);
  return ["--ok", "--warn", "--danger"].map((n) => cs.getPropertyValue(n).trim()).join(" ");
}`

func (b *browser) pickTheme(t *testing.T, theme string) {
	t.Helper()
	b.click(t, "#btn-appearance")
	b.click(t, `input[name="ui-theme"][value="`+theme+`"]`)
	b.click(t, "#appearance-close")
}

// TestThemeIsStoredAndAppliedBeforeAppJs picks a theme, then reloads with app.js blocked: <html> must
// still carry the theme, so a saved theme is applied before first paint instead of flashing the default.
func TestThemeIsStoredAndAppliedBeforeAppJs(t *testing.T) {
	srv := startUI(t, "en", false)
	b := newBrowser(t)
	b.open(t, srv, "lang=en")

	if got := b.evalString(t, `() => document.documentElement.getAttribute("data-theme") || "none"`); got != "none" {
		t.Fatalf("data-theme before any choice = %q, want none (default look)", got)
	}
	b.pickTheme(t, "daylight")
	if got := b.evalString(t, `() => document.documentElement.dataset.theme + "/" + document.documentElement.dataset.mode`); got != "daylight/light" {
		t.Fatalf("after picking Daylight: %q, want daylight/light", got)
	}

	// boot-lang.js runs from <head>. With app.js blocked, only boot-lang.js can have set the theme.
	abortRoute(t, b, "**/app.js")
	b.allowPageError("ERR_FAILED")
	if _, err := b.page.Goto(srv.baseURL+"/?lang=en", playwright.PageGotoOptions{
		WaitUntil: playwright.WaitUntilStateLoad,
	}); err != nil {
		t.Fatalf("Goto without app.js: %v", err)
	}
	if got := b.evalString(t, `() => document.documentElement.getAttribute("data-theme") || "none"`); got != "daylight" {
		t.Errorf("data-theme without app.js = %q, want daylight (set before first paint)", got)
	}
	if err := b.page.Unroute("**/app.js"); err != nil {
		t.Fatalf("unroute: %v", err)
	}
	b.open(t, srv, "lang=en")

	b.pickTheme(t, "default")
	b.open(t, srv, "lang=en")
	if got := b.evalString(t, `() => document.documentElement.getAttribute("data-theme") || "none"`); got != "none" {
		t.Errorf("after going back to the default: data-theme = %q, want none", got)
	}
	b.assertNoPageErrors(t)
}

// TestThemesDoNotChangeStatusColours checks that every dark preset ends up with the same ok, warn
// and danger colours, and that the light preset uses its own fixed set.
func TestThemesDoNotChangeStatusColours(t *testing.T) {
	srv := startUI(t, "en", false)
	b := newBrowser(t)
	b.open(t, srv, "lang=en")

	themes := b.evalStrings(t, `() => Array.from(document.querySelectorAll('input[name="ui-theme"]')).map((r) => r.value)`)
	if len(themes) < 2 {
		t.Fatalf("theme options = %v", themes)
	}
	var dark string
	for _, th := range themes {
		if th == "default" {
			continue
		}
		b.pickTheme(t, th)
		mode := b.evalString(t, `() => document.documentElement.dataset.mode`)
		colours := b.evalString(t, statusColoursJS)
		if strings.Count(colours, "#") != 3 {
			t.Errorf("%s: status colours not set: %q", th, colours)
			continue
		}
		switch mode {
		case "dark":
			if dark == "" {
				dark = colours
			} else if colours != dark {
				t.Errorf("%s: status colours %q differ from the other dark presets %q", th, colours, dark)
			}
		case "light":
			if colours == dark && dark != "" {
				t.Errorf("%s: light preset uses the dark status colours %q", th, colours)
			}
		default:
			t.Errorf("%s: data-mode = %q, want dark or light", th, mode)
		}
	}
	b.assertNoPageErrors(t)
}

// TestDigitShortcutsAreOffWhileAppearanceIsOpen: the 1-5 view shortcuts must not switch views
// behind the open dialog.
func TestDigitShortcutsAreOffWhileAppearanceIsOpen(t *testing.T) {
	srv := startUI(t, "en", false)
	b := newBrowser(t)
	b.open(t, srv, "lang=en")

	b.click(t, "#btn-appearance")
	if err := b.page.Keyboard().Press("5"); err != nil {
		t.Fatalf("press 5: %v", err)
	}
	active := b.evalString(t, `() => document.querySelector('.rail-btn.active')?.dataset.tab || ""`)
	if active == "safety" {
		t.Errorf("digit shortcut switched to %q behind the open Appearance dialog", active)
	}
	b.click(t, "#appearance-close")
	b.assertNoPageErrors(t)
}
