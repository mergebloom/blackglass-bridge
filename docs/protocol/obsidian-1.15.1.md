# Obsidian 1.15.1 macOS client candidate

The reviewed macOS DMG is bound to SHA-256
`e05c7e3e2262b14c965bb246dcb74a30fc9098bd669e42957c4d9f788d04fdf4`.

Compared with 1.13.4, the Sync renderer keeps the same outbound operations
and message shapes. Its inbound handler is now a class method and still
dispatches `pong`, `ready`, and `push`. The account helper still performs
the optional preflight and JSON POST. The new renderer drops its calls to
`/user/forgetpass`, `/user/pow-challenge`, `/user/resendconfirmation`,
`/user/signup`, and `/subscription/sync/signup-mobile`. No Server change
was needed for the client build.

The six renderer edits still cover the two control endpoints, exact Sync
data host, CLI socket, CLI runtime home, and CLI registration. The eighteen
branding edits cover the same surfaces as in 1.13.4. The wrapper's three
reviewed regions are unchanged byte-for-byte and occur at new offsets where
applicable.

This is a local build candidate. Packaged launch, Sync, and release
qualification are pending.
