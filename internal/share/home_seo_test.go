package share

// The studio page is an SPA shell: <petri-note> builds every visible
// element from JS, so crawlers and script-less readers get nothing from it
// but <head>. These tests pin the <noscript> summary that gives them
// content (and compose.html's canonical + social cards) against the real
// public/ tree, served through the same handlers main.go uses.

import (
	"html"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func seoPublicTree(t *testing.T) fs.FS {
	t.Helper()
	return os.DirFS(filepath.Join(repoRoot(t), "public"))
}

func seoGet(t *testing.T, h http.Handler, target string) string {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s: got %d, want 200", target, rec.Code)
	}
	return rec.Body.String()
}

var seoTagRE = regexp.MustCompile(`(?s)<[^>]*>`)

// seoVisibleText is what a reader (or a no-JS crawler) takes from markup:
// tags dropped, entities decoded, whitespace collapsed.
func seoVisibleText(markup string) string {
	return strings.Join(strings.Fields(html.UnescapeString(seoTagRE.ReplaceAllString(markup, " "))), " ")
}

// seoMeta returns the content of <meta property|name="key" content="…">.
func seoMeta(doc, key string) (string, bool) {
	re := regexp.MustCompile(`<meta\s+(?:property|name)="` + regexp.QuoteMeta(key) + `"\s+content="([^"]*)"`)
	m := re.FindStringSubmatch(doc)
	if m == nil {
		return "", false
	}
	return html.UnescapeString(m[1]), true
}

func seoCanonicals(doc string) []string {
	var out []string
	for _, m := range regexp.MustCompile(`<link\s+rel="canonical"\s+href="([^"]*)"`).FindAllStringSubmatch(doc, -1) {
		out = append(out, m[1])
	}
	return out
}

// seoHomeSummary returns the body <noscript> block of the studio shell.
func seoHomeSummary(t *testing.T, page string) string {
	t.Helper()
	body := page[strings.Index(page, "<body"):]
	m := regexp.MustCompile(`(?s)<noscript>(.*?)</noscript>`).FindStringSubmatch(body)
	if m == nil {
		t.Fatal("studio shell has no <noscript> summary in <body>")
	}
	if i := strings.Index(body, "<petri-note"); i < 0 || strings.Index(body, "<noscript>") > i {
		t.Fatal("<noscript> summary must come before <petri-note> so it leads the document")
	}
	return m[1]
}

func TestHomeShellHasCrawlableSummary(t *testing.T) {
	pub := seoPublicTree(t)
	page := seoGet(t, DecoratedIndex(nil, pub, ""), "/")

	if !strings.Contains(page, "<title>beats.bitwrap.io — Petri-net beat sequencer</title>") {
		t.Fatal("home <title> changed")
	}
	if n := strings.Count(page, "<h1"); n != 1 {
		t.Fatalf("shell has %d <h1>, want exactly 1 (the app builds its own header with JS)", n)
	}
	summary := seoHomeSummary(t, page)

	h1 := regexp.MustCompile(`(?s)<h1>(.*?)</h1>`).FindStringSubmatch(summary)
	if h1 == nil || seoVisibleText(h1[1]) == "" {
		t.Fatal("summary has no non-empty <h1>")
	}
	var longest int
	for _, p := range regexp.MustCompile(`(?s)<p>(.*?)</p>`).FindAllStringSubmatch(summary, -1) {
		if n := len(seoVisibleText(p[1])); n > longest {
			longest = n
		}
	}
	if longest < 300 {
		t.Fatalf("description paragraph is %d chars, want at least 300", longest)
	}
	if n := len(seoVisibleText(summary)); n < 600 {
		t.Fatalf("summary has %d visible chars, want at least 600", n)
	}

	hrefs := map[string]bool{}
	for _, m := range regexp.MustCompile(`<a href="([^"]+)"`).FindAllStringSubmatch(summary, -1) {
		hrefs[m[1]] = true
	}
	for _, want := range []string{
		"/compose.html", "/feed.html", "/feed.rss", "/archive.html", "/llms.txt", "/llms-full.txt",
		"/schema/beats-share", "https://github.com/stackdump/beats-bitwrap-io",
	} {
		if !hrefs[want] {
			t.Errorf("summary does not link %s", want)
		}
	}
	// Every internal link that names a static file must point at one;
	// /feed.rss and /schema/beats-share are served by routes, not files.
	for href := range hrefs {
		if !strings.HasPrefix(href, "/") || href == "/feed.rss" || href == "/schema/beats-share" {
			continue
		}
		if _, err := fs.Stat(pub, strings.TrimPrefix(href, "/")); err != nil {
			t.Errorf("summary links %s, which is not in public/: %v", href, err)
		}
	}

	// The no-JS style hides the empty app shell and the dead mini-player.
	style := regexp.MustCompile(`(?s)<noscript><style>(.*?)</style></noscript>`).FindStringSubmatch(page)
	if style == nil || !strings.Contains(style[1], "petri-note") || !strings.Contains(style[1], ".pn-fab") {
		t.Fatal("head <noscript><style> must hide petri-note and .pn-fab")
	}
	if !strings.Contains(page, `<petri-note id="app">`) {
		t.Fatal("app mount point changed")
	}
	if got := seoCanonicals(page); len(got) != 1 || got[0] != "https://beats.bitwrap.io/" {
		t.Fatalf("home canonical = %v, want [https://beats.bitwrap.io/]", got)
	}
}

// The gtag injection and the summary both touch the shell; they must coexist.
func TestHomeSummarySurvivesAnalyticsInjection(t *testing.T) {
	old := GoogleAnalyticsID
	GoogleAnalyticsID = "G-TEST"
	defer func() { GoogleAnalyticsID = old }()

	page := seoGet(t, DecoratedIndex(nil, seoPublicTree(t), ""), "/")
	if !strings.Contains(page, "gtag/js?id=G-TEST") {
		t.Fatal("analytics tag not injected")
	}
	seoHomeSummary(t, page)
	if i := strings.Index(page, "gtag/js"); i < 0 || i > strings.Index(page, "</head>") {
		t.Fatal("analytics tag must stay in <head>")
	}
}

// A share link replaces the site-wide SEO block (stripDefaultSEO) but keeps
// the rest of the shell: one canonical, the share's own, and the summary.
func TestShareLinkKeepsSummaryAndSingleCanonical(t *testing.T) {
	store, _ := newTestStore(t)
	cid := computeCid([]byte(fixturePayload))
	put := httptest.NewRequest(http.MethodPut, "/o/"+cid, strings.NewReader(fixturePayload))
	put.Header.Set("Content-Type", "application/ld+json")
	rec := httptest.NewRecorder()
	store.ServeHTTP(rec, put)
	if rec.Code != http.StatusCreated {
		t.Fatalf("seal fixture: got %d, body=%s", rec.Code, rec.Body)
	}

	page := seoGet(t, DecoratedIndex(store, seoPublicTree(t), ""), "/?cid="+cid)
	got := seoCanonicals(page)
	if len(got) != 1 || !strings.Contains(got[0], "/?cid="+cid) {
		t.Fatalf("share canonical = %v, want exactly one pointing at /?cid=%s", got, cid)
	}
	seoHomeSummary(t, page)
	if strings.Contains(page, "default seo") {
		t.Fatal("default SEO block should be stripped on a share page")
	}
}

func TestComposePageHasCanonicalAndSocialCards(t *testing.T) {
	pub := seoPublicTree(t)
	files := http.FileServer(http.FS(pub))
	compose := seoGet(t, files, "/compose.html")
	home := seoGet(t, DecoratedIndex(nil, pub, ""), "/")
	sitemap := seoGet(t, files, "/sitemap.xml")

	const want = "https://beats.bitwrap.io/compose.html"
	if got := seoCanonicals(compose); len(got) != 1 || got[0] != want {
		t.Fatalf("compose canonical = %v, want [%s]", got, want)
	}
	if !strings.Contains(sitemap, "<loc>"+want+"</loc>") {
		t.Fatalf("sitemap.xml does not list %s, so the canonical would disagree with it", want)
	}

	for _, key := range []string{
		"description", "og:type", "og:site_name", "og:title", "og:description", "og:url", "og:image",
		"twitter:card", "twitter:site", "twitter:title", "twitter:description", "twitter:image",
	} {
		if v, ok := seoMeta(compose, key); !ok || v == "" {
			t.Errorf("compose.html is missing <meta %s>", key)
		}
	}
	if v, _ := seoMeta(compose, "og:url"); v != want {
		t.Errorf("og:url = %q, want %q", v, want)
	}
	// Same image and site-level tags as the studio page, but page-specific text.
	for _, key := range []string{"og:image", "twitter:image", "twitter:card", "twitter:site", "og:site_name"} {
		c, _ := seoMeta(compose, key)
		h, _ := seoMeta(home, key)
		if c != h {
			t.Errorf("%s: compose %q != home %q", key, c, h)
		}
	}
	for _, key := range []string{"description", "og:title", "og:description", "twitter:title", "twitter:description"} {
		c, _ := seoMeta(compose, key)
		h, _ := seoMeta(home, key)
		if c == h {
			t.Errorf("%s on compose.html is a copy of the home page text: %q", key, c)
		}
	}
	if !strings.Contains(compose, "<title>compose · beats.bitwrap.io</title>") {
		t.Error("compose <title> changed")
	}
}
