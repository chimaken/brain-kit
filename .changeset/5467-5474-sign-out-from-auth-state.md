---
"@schlessera/brain-ui-react": patch
---

A 401 while the sign-in stays active no longer reads as a sign-out when a file, a GitHub card's detail page or a hygiene media preview loads. A hygiene media preview's 403 no longer suggests a sign-out, and says the device can't review only when the host's own review refusal says so. While the sign-in stays active, the search panel says "Search failed" for an abort it did not start instead of waiting. A sign-in that ends while the Marked untrusted list's body is read, or while a failed mark or clear is checked again, now reads as a sign-out (#5467). The Marked untrusted list says "Couldn't load this list." when the host answers with a server error, a 404 without the list's own error, a 405 or a body it cannot use, and "Can't reach your brain right now." only when no answer came (#5474).
