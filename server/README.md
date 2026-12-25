# Kinokoi server

Relay, the website, and the releases for Windows, Linux and Android. One Node program (22 or later) without
dependencies. The contract is in [phone-link.md](../docs/phone-link.md).

It listens on `127.0.0.1:47640` (`HOST`, `PORT`) behind a proxy that terminates TLS, passes
`Upgrade` through, and appends the client's address to `X-Forwarded-For`. State is in
`KINOKOI_STATE`, `/var/lib/kinokoi` by default.

```sh
node server/cli.mjs admin                # a new password for /admin, signs everyone out
node server/cli.mjs invite "Friend"      # a single-use code for one PC
node server/cli.mjs hosts
node server/cli.mjs revoke <id>
node server/cli.mjs publish app.apk 0.7.0 21
node server/cli.mjs publisher <public key>   # who may upload releases, or none
node --test server/server.test.mjs
```

Run the CLI as the service's user.

`/admin` makes invites, shows which PCs are online and removes them. The password is random
and stored as a digest, sign-ins last 90 days, and attempts are limited per address.

`PUT /android/latest.apk` takes a release from `android/publish.mjs`. `X-Release` is the
base64url manifest and `X-Signature` its Ed25519 signature after the line `kinokoi release`.
The server only knows the public key, and only accepts a higher version code. Phones still
check the APK's own signature before they update.

Desktop releases come from `scripts/publish-desktop.mjs`, signed with the same key.
`PUT /desktop/windows.json` or `linux.json` announces one and answers with the files that are
missing. `PUT /desktop/files/<sha256>` uploads each, with an `X-Signature` of the line
`kinokoi file` and the hash. Announcing it again with every file present publishes it. The
files of the current and the previous release are kept: about 800 MB for Windows and Linux,
and 200 MB for the previous one, which shares most of them.

`landing.mjs` is the front page, `art.mjs` its pictures as text (so that the server stays a
set of `.mjs` files), and `install.mjs` the Linux installer at `/install.sh`.
