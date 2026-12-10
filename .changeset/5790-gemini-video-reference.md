---
"@schlessera/brain-module-images": minor
---

`brain image --ref` takes a video clip (`.mp4`, `.mov`, `.webm`) as context for a new image on Nano Banana 3 and the 3.1 Flash and Flash Lite models (#5790). A clip up to 12 MB is sent inline; a larger one goes through the Gemini Files API (resumable upload, processing, then its URI) and is deleted once the call is over, including when it fails. Routing keeps a clip off Pro and the OpenAI models, and refuses it with a mask, a markup layer or SVG.
