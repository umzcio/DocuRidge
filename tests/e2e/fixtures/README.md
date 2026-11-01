# e2e fixtures

`encrypted-{aes256,aes128,rc4}.pdf`: a two-page pdf-lib document with object
streams, encrypted by qpdf with an empty user password (opens without one) and
an owner password, so DocuRidge has to decrypt it before canonicalizing:

```
qpdf --allow-weak-crypto --object-streams=generate --encrypt '' owner-only <256 | 128 --use-aes=y | 128 --use-aes=n> -- in.pdf out.pdf
```
