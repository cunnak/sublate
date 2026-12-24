"""零第三方依赖的本地 QR Code 生成器（ISO/IEC 18004）。

用于 B 站扫码登录二维码：字节模式、Version 1–10、纠错等级 M、8 掩码自动评分。
渲染层只消费 data:image/svg+xml;base64,...（内联 SVG 或 img 加载均满足严格 CSP），
测试层用 qr_png_bytes 交给 OpenCV QRCodeDetector 做真扫码解码回路验证。
"""

from __future__ import annotations

import base64
import struct
import zlib

# ISO/IEC 18004 Table 9（Level M）：版本 -> (总码字, 每块纠错码字数, 分块数)
_SPEC_M: dict[int, tuple[int, int, int]] = {
    1: (26, 10, 1),
    2: (44, 16, 1),
    3: (70, 26, 1),
    4: (100, 18, 2),
    5: (134, 24, 2),
    6: (172, 16, 4),
    7: (196, 18, 4),
    8: (242, 22, 4),
    9: (292, 22, 5),
    10: (346, 26, 5),
}

_ALIGNMENT_POS: dict[int, tuple[int, ...]] = {
    1: (),
    2: (6, 18),
    3: (6, 22),
    4: (6, 26),
    5: (6, 30),
    6: (6, 34),
    7: (6, 22, 38),
    8: (6, 24, 42),
    9: (6, 26, 46),
    10: (6, 28, 50),
}


def _gf_mul(x: int, y: int) -> int:
    z = 0
    for i in range(8):
        if (y >> i) & 1:
            z ^= x
        x <<= 1
        if x & 0x100:
            x ^= 0x11D
    return z


def _rs_gen_poly(degree: int) -> list[int]:
    poly = [1]
    root = 1
    for _ in range(degree):
        nxt = [0] * (len(poly) + 1)
        for i, coeff in enumerate(poly):
            nxt[i] ^= _gf_mul(coeff, root)
            nxt[i + 1] ^= coeff
        poly = nxt
        root = _gf_mul(root, 0x02)
    return list(reversed(poly))


def _rs_remainder(data: bytes, degree: int) -> bytes:
    gen = _rs_gen_poly(degree)
    result = [0] * degree
    for byte in data:
        factor = byte ^ result[0]
        result = result[1:] + [0]
        if factor:
            for i in range(degree):
                result[i] ^= _gf_mul(gen[i + 1], factor)
    return bytes(result)


def _block_structure(version: int) -> list[int]:
    total_cw, ec_per_block, num_blocks = _SPEC_M[version]
    short_total = total_cw // num_blocks
    num_short = num_blocks - (total_cw % num_blocks)
    data_lens = [short_total - ec_per_block] * num_short
    long_data = short_total + 1 - ec_per_block
    data_lens += [long_data] * (num_blocks - num_short)
    return data_lens


def _total_data_codewords(version: int) -> int:
    return sum(_block_structure(version))


def _make_codewords(payload: bytes, version: int) -> bytes:
    data_lens = _block_structure(version)
    capacity = sum(data_lens) * 8
    count_bits = 8 if version <= 9 else 16
    bits: list[int] = []

    def push(val: int, length: int) -> None:
        for shift in range(length - 1, -1, -1):
            bits.append((val >> shift) & 1)

    push(0b0100, 4)
    push(len(payload), count_bits)
    for b in payload:
        push(b, 8)
    push(0, min(4, capacity - len(bits)))
    while len(bits) % 8 != 0:
        bits.append(0)
    pad = 0xEC
    while len(bits) < capacity:
        push(pad, 8)
        pad ^= 0xEC ^ 0x11
    raw = bytearray()
    for offset in range(0, len(bits), 8):
        byte = 0
        for bit in bits[offset : offset + 8]:
            byte = (byte << 1) | bit
        raw.append(byte)

    _, ec_per_block, _ = _SPEC_M[version]
    blocks: list[tuple[bytes, bytes]] = []
    cursor = 0
    for length in data_lens:
        chunk = bytes(raw[cursor : cursor + length])
        cursor += length
        blocks.append((chunk, _rs_remainder(chunk, ec_per_block)))

    out = bytearray()
    max_data = max(data_lens)
    for i in range(max_data):
        for data_part, _ in blocks:
            if i < len(data_part):
                out.append(data_part[i])
    for i in range(ec_per_block):
        for _, ec_part in blocks:
            out.append(ec_part[i])
    return bytes(out)


def _mask_bit(mask: int, row: int, col: int) -> bool:
    if mask == 0:
        return (row + col) % 2 == 0
    if mask == 1:
        return row % 2 == 0
    if mask == 2:
        return col % 3 == 0
    if mask == 3:
        return (row + col) % 3 == 0
    if mask == 4:
        return (row // 2 + col // 3) % 2 == 0
    if mask == 5:
        return (row * col) % 2 + (row * col) % 3 == 0
    if mask == 6:
        return ((row * col) % 2 + (row * col) % 3) % 2 == 0
    return ((row + col) % 2 + (row * col) % 3) % 2 == 0


def _penalty(matrix: list[list[bool]]) -> int:
    size = len(matrix)
    score = 0
    for axis in range(2):
        for line in range(size):
            run = 1
            prev = matrix[line][0] if axis == 0 else matrix[0][line]
            for idx in range(1, size):
                cur = matrix[line][idx] if axis == 0 else matrix[idx][line]
                if cur == prev:
                    run += 1
                else:
                    if run >= 5:
                        score += 3 + (run - 5)
                    run = 1
                    prev = cur
            if run >= 5:
                score += 3 + (run - 5)
    for r in range(size - 1):
        for c in range(size - 1):
            val = matrix[r][c]
            if val == matrix[r][c + 1] == matrix[r + 1][c] == matrix[r + 1][c + 1]:
                score += 3
    pattern_a = [True, False, True, True, True, False, True, False, False, False, False]
    pattern_b = [False, False, False, False, True, False, True, True, True, False, True]
    for line in range(size):
        row = matrix[line]
        col = [matrix[r][line] for r in range(size)]
        for arr in (row, col):
            for start in range(size - 10):
                sub = arr[start : start + 11]
                if sub == pattern_a or sub == pattern_b:
                    score += 40
    dark = sum(1 for row in matrix for cell in row if cell)
    total = size * size
    score += int(abs(dark * 100 // total - 50) // 5) * 10
    return score


def encode_qr_matrix(text: str) -> list[list[bool]]:
    """把文本编码为 list[list[bool]]（True=黑模块，False=白模块，不含静区）。"""
    if not isinstance(text, str) or not text:
        raise ValueError("二维码内容不能为空")
    payload = text.encode("utf-8")
    version = 0
    for ver in range(1, 11):
        count_bits = 8 if ver <= 9 else 16
        if 4 + count_bits + len(payload) * 8 <= _total_data_codewords(ver) * 8:
            version = ver
            break
    if version == 0:
        raise ValueError("二维码内容超出 Version 1–10 Byte 模式容量（约 210 字节）")

    codewords = _make_codewords(payload, version)
    data_bits: list[int] = []
    for byte in codewords:
        for shift in range(7, -1, -1):
            data_bits.append((byte >> shift) & 1)

    size = version * 4 + 17
    modules = [[False] * size for _ in range(size)]
    is_func = [[False] * size for _ in range(size)]

    def set_func(row: int, col: int, val: bool) -> None:
        if 0 <= row < size and 0 <= col < size:
            modules[row][col] = val
            is_func[row][col] = True

    def draw_finder(cr: int, cc: int) -> None:
        for dr in range(-4, 5):
            for dc in range(-4, 5):
                dist = max(abs(dr), abs(dc))
                set_func(cr + dr, cc + dc, dist not in (2, 4))

    for i in range(size):
        set_func(6, i, i % 2 == 0)
        set_func(i, 6, i % 2 == 0)
    draw_finder(3, 3)
    draw_finder(3, size - 4)
    draw_finder(size - 4, 3)

    positions = _ALIGNMENT_POS[version]
    for r in positions:
        for c in positions:
            if (r <= 8 and c <= 8) or (r <= 8 and c >= size - 9) or (r >= size - 9 and c <= 8):
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    set_func(r + dr, c + dc, max(abs(dr), abs(dc)) != 1)

    def draw_format(mask: int) -> None:
        fmt_data = mask & 0b111
        rem = fmt_data
        for _ in range(10):
            rem = (rem << 1) ^ ((rem >> 9) * 0x537)
        bits = ((fmt_data << 10) | rem) ^ 0x5412

        def bit_at(idx: int) -> bool:
            return ((bits >> idx) & 1) != 0

        for i in range(15):
            bit = bit_at(i)
            if i < 6:
                set_func(i, 8, bit)
            elif i < 8:
                set_func(i + 1, 8, bit)
            else:
                set_func(size - 15 + i, 8, bit)
        for i in range(15):
            bit = bit_at(i)
            if i < 8:
                set_func(8, size - i - 1, bit)
            elif i < 9:
                set_func(8, 7, bit)
            else:
                set_func(8, 14 - i, bit)
        set_func(size - 8, 8, True)

    draw_format(0)

    if version >= 7:
        vrem = version
        for _ in range(12):
            vrem = (vrem << 1) ^ ((vrem >> 11) * 0x1F25)
        vbits = (version << 12) | vrem
        for i in range(18):
            bit = ((vbits >> i) & 1) != 0
            a = size - 11 + i % 3
            b = i // 3
            set_func(a, b, bit)
            set_func(b, a, bit)

    bit_idx = 0
    row = size - 1
    inc = -1
    col = size - 1
    while col >= 1:
        c_left = col - 1 if col <= 6 else col
        pair = (c_left, c_left - 1)
        while True:
            for c in pair:
                if not is_func[row][c]:
                    modules[row][c] = (
                        bool(data_bits[bit_idx]) if bit_idx < len(data_bits) else False
                    )
                    bit_idx += 1
            row += inc
            if row < 0 or row >= size:
                row -= inc
                inc = -inc
                break
        col -= 2

    best_matrix: list[list[bool]] | None = None
    best_score: int | None = None
    for mask in range(8):
        for r in range(size):
            for c in range(size):
                if not is_func[r][c] and _mask_bit(mask, r, c):
                    modules[r][c] = not modules[r][c]
        draw_format(mask)
        score = _penalty(modules)
        if best_score is None or score < best_score:
            best_score = score
            best_matrix = [list(row) for row in modules]
        for r in range(size):
            for c in range(size):
                if not is_func[r][c] and _mask_bit(mask, r, c):
                    modules[r][c] = not modules[r][c]

    assert best_matrix is not None
    return best_matrix


def qr_svg_data_url(text: str, *, scale: int = 6, border: int = 4) -> str:
    """生成带白底静区的内联 SVG data URL（零外链、深色/浅色皮肤下均高对比）。"""
    if scale <= 0 or border < 0:
        raise ValueError("scale 必须为正整数，border 不能为负")
    matrix = encode_qr_matrix(text)
    n = len(matrix)
    dim = n + border * 2
    size_px = dim * scale
    parts: list[str] = []
    for r, row in enumerate(matrix):
        c = 0
        while c < n:
            if row[c]:
                start = c
                while c < n and row[c]:
                    c += 1
                run = c - start
                parts.append(
                    f"M{(start + border) * scale} {(r + border) * scale}"
                    f"h{run * scale}v{scale}h{-run * scale}z"
                )
            else:
                c += 1
    path_d = "".join(parts)
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size_px}" height="{size_px}" '
        f'viewBox="0 0 {size_px} {size_px}" shape-rendering="crispEdges">'
        f'<rect width="{size_px}" height="{size_px}" fill="#ffffff"/>'
        f'<path d="{path_d}" fill="#000000"/></svg>'
    )
    encoded = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return "data:image/svg+xml;base64," + encoded


def qr_png_bytes(text: str, *, scale: int = 6, border: int = 4) -> bytes:
    """用标准库 zlib + struct 输出灰度 PNG（8 位色深，color type 0）。"""
    if scale <= 0 or border < 0:
        raise ValueError("scale 必须为正整数，border 不能为负")
    matrix = encode_qr_matrix(text)
    n = len(matrix)
    dim = n + border * 2
    width = dim * scale

    def chunk(tag: bytes, body: bytes) -> bytes:
        return (
            struct.pack(">I", len(body))
            + tag
            + body
            + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)
        )

    raw_rows = bytearray()
    for r in range(-border, n + border):
        line = bytearray([0])
        if 0 <= r < n:
            row = matrix[r]
            for c in range(-border, n + border):
                val = 0 if (0 <= c < n and row[c]) else 255
                line.extend(bytes([val]) * scale)
        else:
            line.extend(b"\xff" * width)
        row_bytes = bytes(line)
        for _ in range(scale):
            raw_rows.extend(row_bytes)

    ihdr = struct.pack(">IIBBBBB", width, dim * scale, 8, 0, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw_rows), 6))
        + chunk(b"IEND", b"")
    )
