---
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

Under reduced motion, hover and focus colours, copy reveals and disclosure chevrons change at once instead of fading. The kit's `tokens.css` sets Tailwind's default transition length to zero under `prefers-reduced-motion: reduce` and inside `[data-motion="reduce"]`, which stills every `transition-*` utility that sets no length of its own, such as a tool step's row in chat. The app's own link and streaming-line transitions now run only when motion is wanted.
