# Data Plan

No external data sources: the artifact is populated by user input and its own actions.

## Design references consulted (v48 全场景寻优, 2026-12-24)

- Matrix initial sync + since-token incremental sync (onboarding packet = initial snapshot + latestChatId cursor, then getUnreadForMe incremental):
  - https://deepwiki.com/wikiw2025/matrixorgsynapse8744/4.2-sync-and-real-time-events
  - https://uhoreg.gitlab.io/matrix-tutorial/sync.html
  - https://pub.dev/documentation/matrix/17.1.0/matrix_api_lite_generated_api/Api/sync.html
- Idempotent consumer / at-least-once delivery (dedupe by stable msgUid/dedupeKey per consumer, not by second or identical text):
  - https://learn.microsoft.com/mt-mt/azure/architecture/patterns/idempotent-consumer
  - https://alivedise.github.io/backend-engineering-essentials/messaging/idempotent-message-processing
- Exponential backoff with jitter (deterministic per-message jitter on forward retries, avoid thundering herd):
  - https://builder.aws.com/content/3LPO5vYxEVcBMB8eykYpWUA5BRQ/exponential-backoff-with-jitter-retries-in-type-script
  - https://alivedise.github.io/backend-engineering-essentials/resilience/retry-strategies-and-exponential-backoff

## Design references consulted (v60 平滑防跳, 2026-12-24)

- use-stick-to-bottom mechanism (ResizeObserver + velocity spring + user-scroll escape), self-implemented, no dependency added:
  - https://npm.io/package/use-stick-to-bottom
  - https://github.com/stackblitz-labs/use-stick-to-bottom
- CSS overflow-anchor pin-to-bottom (considered; JS spring is the single scroll writer instead):
  - https://css-tricks.com/books/greatest-css-tricks/pin-scrolling-to-bottom/
- Element (Matrix) ScrollPanel BACAT + Prevent Shrinking (fixed slots, no scrollTop writes while user scrolls):
  - https://web-docs.element.dev/scrolling.html
- Telegram Web fastSmoothScroll / single cancellable scroll animation:
  - https://deepwiki.com/loyldg/mytelegram-webk/13.2-dom-and-general-helpers
  - https://deepwiki.com/ulu-telegram/app/4.1.1-message-list-and-virtual-scrolling
- Virtual lists deferred at ~300 messages (height-estimate jump risk):
  - https://virtuoso.dev/react-virtuoso/api-reference/virtuoso/
  - https://detourguru.github.io/en/posts/virtuoso-chat-bottom/
  - https://tanstack.com/virtual/latest/docs/chat
- FLIP/layout animation scoped to small surfaces only:
  - https://mirzaa.dev/blog/framer-motion-nextjs-16
- content-visibility deferred (pin-accuracy risk at this scale):
  - https://handoff.design/css-performance/content-visibility/
  - https://github.com/huggingface/chat-ui/pull/2391
- visualViewport keyboard handling:
  - https://www.observerviewport.com/core-observer-fundamentals-browser-apis/visual-viewport-and-mobile-viewport-units/handling-the-mobile-virtual-keyboard-with-visualviewport/
