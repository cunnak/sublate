# Third-Party Notices

This repository is distributed under the MIT License (see `LICENSE`). The following third-party components are bundled with the desktop application and are **not** relicensed under the repository's MIT License. Their own terms apply.

## Fonts

### Geist Sans / Geist Mono

- **Files:** `desktop/assets/fonts/Geist-Variable.woff2`, `desktop/assets/fonts/GeistMono-Variable.woff2`
- **Copyright:** Copyright (c) 2023 Vercel, Inc. and contributors.
- **License:** SIL Open Font License, Version 1.1 (OFL-1.1).
- **Source / package version:** `geist@1.9.2` (npm package `geist`, https://www.npmjs.com/package/geist), files copied from `dist/fonts/geist-sans/Geist-Variable.woff2` and `dist/fonts/geist-mono/GeistMono-Variable.woff2`.
- **License text:** `desktop/assets/fonts/licenses/Geist-OFL-1.1.txt`.
- **Notes:** The font files are bundled unmodified for offline UI rendering. OFL-1.1 permits embedding and redistribution as part of a larger work; the font files may not be sold by themselves, and any modified version must not use the reserved font name.

### MiSans

- **Files:** `desktop/assets/fonts/MiSans-Regular.woff2`, `desktop/assets/fonts/MiSans-Medium.woff2`, `desktop/assets/fonts/MiSans-Semibold.woff2`
- **Copyright / owner:** 小米科技有限责任公司 (Xiaomi Technology Co., Ltd.).
- **Source / version:** Official MiSans distribution package `MiSans.zip` from the official Xiaomi HyperOS font download page (https://hyperos.mi.com/font/zh/download/), download endpoint `https://hyperos.mi.com/font-download/MiSans.zip`; archive metadata: Last-Modified 2023-10-19, size 227,880,072 bytes. Files copied from `MiSans/woff2/MiSans-{Regular,Medium,Semibold}.woff2` in that archive.
- **License:** 《MiSans 字体知识产权许可协议》 (MiSans Font Intellectual Property License Agreement). The official license PDF is bundled at `desktop/assets/fonts/licenses/MiSans-LICENSE.pdf`; official page: https://hyperos.mi.com/font/zh/download/.
- **Key constraints:**
  - MiSans is **not** licensed under the MIT License and is **not** relicensed by this repository.
  - The font files are bundled unmodified. Do not modify, rename, or create derivative glyphs from the MiSans font.
  - Do not redistribute MiSans as a standalone font package; it may only be used as an embedded UI font within this software as permitted by the MiSans license.
  - The copyright and license notice must be retained in the application's "About" / third-party notices.
- **Application notice (also shown in 设置 → 关于):** 本软件界面中文字体使用了小米 MiSans 字体，该字体归小米科技有限责任公司所有并遵循《MiSans 字体知识产权许可协议》，不适用本软件的 MIT 开源再授权。

## JavaScript Dependencies

The desktop renderer uses MIT/ISC-licensed packages, including Radix UI primitives (`@radix-ui/react-*`, MIT) and `lucide-react` (ISC). Their full license texts are available in `desktop/node_modules` after installation and in each package's repository. The desktop application's dependency tree is checked for GPL/AGPL licenses as part of the M1 quality gates.

---

For questions about third-party licensing, open an issue in the repository.
