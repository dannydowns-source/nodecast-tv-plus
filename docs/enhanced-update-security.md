# Enhanced update signing

Automatic execution is disabled regardless of signature status. Staging is Windows-only and administrator-authorized.

Generate an Ed25519 key pair offline using `openssl genpkey -algorithm ED25519 -out update-private.pem` and `openssl pkey -in update-private.pem -pubout -out update-public.pem`. Keep the private key offline and restricted. Configure the PEM private key as the GitHub Actions repository secret `NODECAST_UPDATE_SIGNING_KEY` (prefer a protected publishing environment and restrict branch access). Never commit keys or paste private keys into chat. Configure the independently obtained public PEM as `NODECAST_UPDATE_PUBLIC_KEY` in the NodeCast server process environment; restart the server. A scheduled task may require explicit environment provisioning. Verify the public key fingerprint through a separate trusted channel. Do not trust a public key supplied by the release itself.

The signed message is UTF-8: installer filename, newline, 12-character build, newline, lowercase SHA-256, newline. The release contains `installer-signature.txt` (base64 Ed25519 signature). Without a signing secret, releases remain unsigned; with a configured public key, missing or invalid signatures block staging. Without a public key, staging is checksum-only and execution stays disabled.

Before enabling execution: validate real signed releases, key rotation/revocation, Windows ACLs, process locking, fresh rehash and signature verification immediately before launch, and rollback on a disposable Windows installation. Detached signatures are not Windows Authenticode signatures.
