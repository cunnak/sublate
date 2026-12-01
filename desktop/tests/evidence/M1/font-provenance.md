# M1 Font Provenance

All font files in `desktop/assets/fonts/` are offline, unmodified WOFF2 files used by the desktop UI.

## Geist

- Package: `geist@1.9.2`
- Source: npm package `geist` tarball `geist-1.9.2.tgz` (registry.npmmirror.com mirror of the npm package).
- Copied files:
  - `desktop/assets/fonts/Geist-Variable.woff2` from `package/dist/fonts/geist-sans/Geist-Variable.woff2`
  - `desktop/assets/fonts/GeistMono-Variable.woff2` from `package/dist/fonts/geist-mono/GeistMono-Variable.woff2`
- License: SIL Open Font License 1.1; full text at `desktop/assets/fonts/licenses/Geist-OFL-1.1.txt`.

## MiSans

- Official package: `MiSans.zip` from the official Xiaomi HyperOS font download endpoint `https://hyperos.mi.com/font-download/MiSans.zip`.
- Download page: `https://hyperos.mi.com/font/zh/download/`
- Archive metadata observed via HTTP HEAD: Content-Length 227,880,072 bytes; Last-Modified 2023-10-19 09:36:43 GMT.
- Copied files (unmodified, from `MiSans/woff2/`):
  - `MiSans-Regular.woff2`
  - `MiSans-Medium.woff2`
  - `MiSans-Semibold.woff2`
- License: 《MiSans 字体知识产权许可协议》; official PDF downloaded from `https://hyperos.mi.com/font-download/MiSans%E5%AD%97%E4%BD%93%E7%9F%A5%E8%AF%86%E4%BA%A7%E6%9D%83%E8%AE%B8%E5%8F%AF%E5%8D%8F%E8%AE%AE.pdf` and stored at `desktop/assets/fonts/licenses/MiSans-LICENSE.pdf`.

## File integrity (observed with PowerShell Get-FileHash and magic-byte check)

| File | Bytes | Magic | SHA-256 |
|---|---:|---|---|
| Geist-Variable.woff2 | 69,488 | wOF2 | 3626eba547294501c8a4d662c7d9ea3b49734409a4c5a1ccf12fa86429b1687e |
| GeistMono-Variable.woff2 | 71,212 | wOF2 | 5d93ee62680bbec1abc5405c2658311f9396f6f9a821ef8551ec463887e600d4 |
| MiSans-Regular.woff2 | 4,858,624 | wOF2 | d704c1a932c0bd7e8a071d276cd81c0ed0c9fecfa26ac234f4bed0559fe1cb2d |
| MiSans-Medium.woff2 | 4,942,368 | wOF2 | 44e28ca6c2f0ca79829f192831ef87b5eec7c464f5cfb7a83467f57bb6e58114 |
| MiSans-Semibold.woff2 | 5,034,212 | wOF2 | 78227c6ec59566785c65ac0b5312328bfa2f879918f3d7403725785615a9a8f6 |

No font glyph was modified; no external font CDN is used at runtime.
