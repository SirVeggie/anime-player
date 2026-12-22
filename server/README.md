# Kinokoi server

Relay, Android releases and the install page. One Node program (22 or later) without
dependencies. The contract is in [phone-link.md](../docs/phone-link.md).

It listens on `127.0.0.1:47640` (`HOST`, `PORT`) behind a proxy that terminates TLS, passes
`Upgrade` through, and appends the client's address to `X-Forwarded-For`. State is in
`KINOKOI_STATE`, `/var/lib/kinokoi` by default.

```sh
node server/cli.mjs invite "Friend"      # a single-use code for one PC
node server/cli.mjs hosts
node server/cli.mjs revoke <id>
node server/cli.mjs publish app.apk 0.7.0 21
node --test server/server.test.mjs
```

Run the CLI as the service's user.
