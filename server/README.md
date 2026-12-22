# Kinokoi server

Relay, Android releases and the install page. One Node program (22 or later) without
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
