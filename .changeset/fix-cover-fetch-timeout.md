---
"frontend": patch
---

fix: add an 8 s timeout to cover image fetches so stalled requests fall back to the URL instead of blocking `songChange`
