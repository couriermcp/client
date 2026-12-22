#!/usr/bin/env python3
"""CourierMCP local half-page A4 composer (runs only on the user's machine).

A4 landscape at 254 dpi (2970x2100 px). The left half holds the carrier waybill,
the right half the packing list. Nothing here prints; the spooler only accepts
a sheet this script marked, and only after --verify-sheet rebuilds its left half.

Commands
  --geometry
  --render-pages PAGES.json --out LABEL.png [--image-cache DIR]
  --carrier sf --label W-label.png --pages W-pages.json --out W-half-page.png
        [--packing P.json | --text-file T | --text S] [--image-cache DIR] [--trusted-grids F]
  --carrier jd --label W-label.pdf --out W-half-page.png [--packing P.json | ...]
  --verify-sheet W-half-page.png --id W --carrier sf|jd [--image-cache DIR] [--trusted-grids F]
  --qr-matrix PAYLOAD           (QR symbol as the JS `qrcode` 1.5.4 package builds it)
  --check-image-url URL         (allowlist decision only, no request)

Exit codes: 0 ok, 1 refused (code on stderr), 3 label_image_host_denied.
SF labels are drawn upright at their own size (fit 'native', never enlarged).
JD portal PDFs are scaled to the left panel (fit 'fit-half').
"""
import base64
import hashlib
import io
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
    from PIL.PngImagePlugin import PngInfo
except ImportError:
    Image = ImageDraw = ImageFont = PngInfo = None

# --- sheet geometry ---
DPI = 254
PX_PER_MM = DPI / 25.4
# A4 landscape; each panel is the physical half, 148.5x210 mm.
A4_MM = (297.0, 210.0)
HALF_MM = 148.5
TEXT_PAD_MM = 5.0
TEXT_START_PT = 12.0
TEXT_STEP_PT = 0.5
# Printed floor at 254 dpi. Text never shrinks below this to fit.
TEXT_MIN_PT = 11.0
LINE_BOX = 1.35

HALF_PAGE_KEY = 'CourierMCP-HalfPage'
HALF_PAGE_VALUE = 'v1'
SLIP_KEY = 'CourierMCP-Slip'

EXIT_REFUSED = 1
EXIT_IMAGE_HOST_DENIED = 3

CJK_SYSTEM_FONTS = [
    '/Library/Fonts/Arial Unicode.ttf',
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    '/System/Library/Fonts/Supplemental/Arial Unicode.ttf',
    '/System/Library/Fonts/PingFang.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
    'C:/Windows/Fonts/msjh.ttc',
    'C:/Windows/Fonts/msjhl.ttc',
    'C:/Windows/Fonts/msyh.ttc',
    'C:/Windows/Fonts/mingliu.ttc',
]

LATIN_FALLBACK_FONTS = [
    'C:/Windows/Fonts/arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
]

FONTS = CJK_SYSTEM_FONTS + LATIN_FALLBACK_FONTS


class HalfPageError(Exception):
    def __init__(self, code, exit_code=EXIT_REFUSED):
        super().__init__(code)
        self.code = code
        self.exit_code = exit_code


def px(mm):
    return int(round(float(mm) * PX_PER_MM))


def geometry():
    return {
        'dpi': DPI,
        'orientation': 'landscape',
        'paperMm': [A4_MM[0], A4_MM[1]],
        'pagePx': [px(A4_MM[0]), px(A4_MM[1])],
        'halfMm': HALF_MM,
        'textPadMm': TEXT_PAD_MM,
        'textStartPt': TEXT_START_PT,
        'textStepPt': TEXT_STEP_PT,
        'textMinPt': TEXT_MIN_PT,
        'lineBox': LINE_BOX,
        'linesPerPt': {str(pt): text_capacity(pt) for pt in (12.0, 11.5, 11.0)},
        'fold': 'vertical',
        'labelHalf': 'left',
        'textHalf': 'right',
        'fit': {'sf': 'native', 'jd': 'fit-half'},
    }


def flatten_image(image):
    if image.mode in ('RGBA', 'LA') or (image.mode == 'P' and 'transparency' in image.info):
        image = image.convert('RGBA')
        background = Image.new('RGB', image.size, 'white')
        background.paste(image, mask=image.split()[-1])
        return background
    return image.convert('RGB')


_FONT_CACHE = {}


def _bundled_font_candidates():
    out = []
    font_dir = os.environ.get('COURIERMCP_FONTS_DIR', '').strip()
    if font_dir and os.path.isdir(font_dir):
        for name in sorted(os.listdir(font_dir)):
            if name.lower().endswith(('.ttf', '.otf', '.ttc')):
                out.append(os.path.join(font_dir, name))
    return out


def load_font(size_pt):
    size = max(1, int(round(float(size_pt) * DPI / 72.0)))
    if size in _FONT_CACHE:
        return _FONT_CACHE[size]
    for path in CJK_SYSTEM_FONTS + _bundled_font_candidates() + LATIN_FALLBACK_FONTS:
        if Path(path).exists():
            try:
                font = ImageFont.truetype(path, size)
                _FONT_CACHE[size] = font
                return font
            except OSError:
                continue
    raise HalfPageError('text_unreadable')


def text_width(font, value):
    if not value:
        return 0
    return font.getlength(value)


def wrap_paragraph(paragraph, font, max_width):
    if paragraph == '':
        return ['']
    lines = []
    current = ''
    for word in paragraph.split(' '):
        piece = word if current == '' else current + ' ' + word
        if text_width(font, piece) <= max_width:
            current = piece
            continue
        if current:
            lines.append(current)
            current = ''
        if text_width(font, word) <= max_width:
            current = word
            continue
        token = ''
        for ch in word:
            trial = token + ch
            if token and text_width(font, trial) > max_width:
                lines.append(token)
                token = ch
            else:
                token = trial
        current = token
    lines.append(current)
    return lines


def overflow_notice(count):
    return f'＋未印 {count} 行'


def line_height(size_pt):
    return max(1, int(round(size_pt * DPI / 72.0 * LINE_BOX)))


def text_box():
    x = px(HALF_MM + TEXT_PAD_MM)
    y0 = px(TEXT_PAD_MM)
    return x, y0, px(A4_MM[0] - TEXT_PAD_MM) - x, px(A4_MM[1] - TEXT_PAD_MM) - y0


def text_capacity(size_pt):
    return text_box()[3] // line_height(size_pt)


def draw_checkbox_square(draw, x, y, size_px):
    pad = max(1, int(round(size_px * 0.14)))
    box = max(6, int(round(size_px * 0.72)))
    thick = max(2, int(round(DPI / 127.0)))
    top = y + max(1, int(round((size_px - box) * 0.52)))
    draw.rectangle([x + pad, top, x + pad + box, top + box], outline='black', width=thick)
    return x + pad + box + max(4, int(round(size_px * 0.3)))


def layout_text_range(text, max_width, max_height, start_pt=TEXT_START_PT, min_pt=TEXT_MIN_PT):
    if text == '':
        return [], None, 0, 'full', start_pt, 0
    size = start_pt
    chosen = None
    while size >= min_pt - 1e-6:
        font = load_font(size)
        lines = []
        for paragraph in text.split('\n'):
            lines.extend(wrap_paragraph(paragraph, font, max_width))
        line_h = line_height(size)
        if len(lines) * line_h <= max_height:
            fit = 'full' if abs(size - start_pt) < 1e-6 else 'reduced'
            return lines, font, line_h, fit, size, 0
        chosen = (lines, font, line_h, size)
        size = round(size - TEXT_STEP_PT, 2)
    lines, font, line_h, size = chosen
    keep = max(1, max_height // line_h)
    if keep == 1:
        return [overflow_notice(len(lines))], font, line_h, 'truncated', size, len(lines)
    shown = lines[:keep - 1]
    omitted = len(lines) - len(shown)
    shown.append(overflow_notice(omitted))
    return shown, font, line_h, 'truncated', size, omitted


# 12pt -> 11.5pt -> 11pt with a 1.35x line box (35 / 36 / 38 lines). Still too
# long at 11pt: the last line becomes "＋未印 N 行" and the omission is reported.
def layout_text(text, max_width, max_height):
    return layout_text_range(text, max_width, max_height, TEXT_START_PT, TEXT_MIN_PT)


def draw_text(sheet, text, start_pt=TEXT_START_PT):
    draw = ImageDraw.Draw(sheet)
    x, y0, max_w, max_h = text_box()
    lines, font, line_h, fit, size, omitted = layout_text_range(text, max_w, max_h, start_pt, TEXT_MIN_PT)
    y = y0
    font_px = max(1, int(round(float(size) * DPI / 72.0)))
    for line in lines:
        if line.startswith('☐ ') or line.startswith('[ ] '):
            label = line[2:] if line.startswith('☐ ') else line[4:]
            tx = draw_checkbox_square(draw, x, y, font_px)
            draw.text((tx, y), label, fill='black', font=font)
        else:
            draw.text((x, y), line, fill='black', font=font)
        y += line_h
    return {
        'textFit': fit,
        'textPt': size,
        'textLines': len(lines) - (1 if fit == 'truncated' else 0),
        'textLinesOmitted': omitted,
    }


def draw_fold(sheet):
    draw = ImageDraw.Draw(sheet)
    x = px(HALF_MM)
    y = px(4)
    end = px(A4_MM[1] - 4)
    dash = px(2)
    gap = px(2)
    while y < end:
        y2 = min(end, y + dash)
        draw.line([(x, y), (x, y2)], fill=(176, 176, 176), width=1)
        y = y2 + gap


def contain(image, target):
    tw, th = target
    factor = min(tw / image.width, th / image.height)
    resized = image.resize(
        (max(1, int(round(image.width * factor))), max(1, int(round(image.height * factor)))),
        Image.Resampling.LANCZOS,
    )
    canvas = Image.new('RGB', target, 'white')
    canvas.paste(resized, ((tw - resized.width) // 2, (th - resized.height) // 2))
    return canvas


def compose_sheet(label, width_mm, height_mm, text, fit='native', start_pt=TEXT_START_PT):
    if width_mm <= 0 or height_mm <= 0:
        raise HalfPageError('label_size_required')
    sheet = Image.new('RGB', (px(A4_MM[0]), px(A4_MM[1])), 'white')
    fitted = min(HALF_MM / width_mm, A4_MM[1] / height_mm)
    # native never enlarges a waybill; fit-half scales up or down to the left panel.
    scale = min(1.0, fitted) if fit != 'fit-half' else fitted
    fold_x = px(HALF_MM)
    page_h = px(A4_MM[1])
    target = (max(1, min(fold_x, px(width_mm * scale))), max(1, min(page_h, px(height_mm * scale))))
    label = flatten_image(label)
    if label.size != target:
        label = contain(label, target)
    if fit == 'fit-half':
        x = max(0, int(round((fold_x - label.width) / 2)))
    else:
        x = 0
    y = max(0, int(round((page_h - label.height) / 2)))
    if x + label.width > fold_x or y + label.height > page_h:
        raise HalfPageError('label_unavailable')
    sheet.paste(label, (x, y))
    text_meta = draw_text(sheet, text, start_pt=start_pt)
    draw_fold(sheet)
    public_scale = 1 if abs(scale - 1) < 1e-9 else round(scale, 6)
    return sheet, {
        'paper': 'A4',
        'orientation': 'landscape',
        'paperMm': [A4_MM[0], A4_MM[1]],
        'dpi': DPI,
        'layout': 'half-page',
        'fold': 'vertical',
        'labelHalf': 'left',
        'textHalf': 'right',
        'fit': fit,
        'labelPlacement': 'native' if public_scale == 1 else 'fit-half',
        'labelScale': public_scale,
        'labelMm': [round(width_mm, 3), round(height_mm, 3)],
        'originPx': [x, y],
        'labelPx': [label.width, label.height],
        'pagePx': [sheet.width, sheet.height],
        **text_meta,
    }


def write_private(path, data):
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0)
    fd = os.open(path, flags, 0o600)
    try:
        if hasattr(os, 'fchmod'):
            os.fchmod(fd, 0o600)
        os.write(fd, data)
    finally:
        os.close(fd)


def png_bytes(image, marks=None):
    buffer = io.BytesIO()
    info = PngInfo()
    for key, value in (marks or []):
        info.add_text(key, value)
    image.save(buffer, format='PNG', dpi=(DPI, DPI), pnginfo=info)
    return buffer.getvalue()


def write_sheet(image, path, slip):
    # The spooler sends only a sheet carrying the half-page mark (before IDAT).
    data = png_bytes(image, [(HALF_PAGE_KEY, HALF_PAGE_VALUE), (SLIP_KEY, json.dumps(slip, sort_keys=True, separators=(',', ':')))])
    write_private(path, data)
    return hashlib.sha256(data).hexdigest()


def normalize_text(value):
    if value is None:
        return ''
    if not isinstance(value, str) or len(value) > 200000:
        raise HalfPageError('text_unreadable')
    text = value.replace('\r\n', '\n').replace('\r', '\n')
    return text[:-1] if text.endswith('\n') else text


def packing_text(packing):
    if not isinstance(packing, dict):
        raise HalfPageError('text_unreadable')
    rule = '-' * 32
    lines = []
    if packing.get('stickerCode'):
        lines.append(f"☐ {packing['stickerCode']}")
    if packing.get('title'):
        lines.append(str(packing['title']))
    if packing.get('reference'):
        lines.append(f"Ref: {packing['reference']}")
    if packing.get('waybillNo'):
        lines.append(f"Waybill: {packing['waybillNo']}")
    sender_lines = [str(x) for x in packing.get('senderLines') or [] if str(x).strip()]
    if sender_lines:
        lines += [rule, '寄件店舖 / Sender', *sender_lines]
    recipient = [str(x) for x in packing.get('recipientLines') or [] if str(x).strip()]
    if recipient:
        lines += [rule, '收件人 / Recipient', *recipient]
    items = [str(x) for x in packing.get('items') or []]
    if items:
        lines.append(rule)
        bullet = '☐ ' if packing.get('checkboxItems') else '• '
        lines += [f'{bullet}{item}' for item in items]
    if packing.get('remark'):
        lines += [rule, f"備註 / Remark: {packing['remark']}"]
    return '\n'.join(lines)


def sheet_text(options):
    given = [key for key in ('text', 'text-file', 'packing') if key in options]
    if len(given) > 1:
        raise HalfPageError('text_conflict')
    try:
        if 'text-file' in options:
            return normalize_text(Path(options['text-file']).read_text(encoding='utf-8-sig'))
        if 'packing' in options:
            return normalize_text(packing_text(json.loads(Path(options['packing']).read_text(encoding='utf-8-sig'))))
    except (OSError, ValueError):
        raise HalfPageError('text_unreadable')
    return normalize_text(options.get('text', ''))


# --- QR: the JS `qrcode` 1.5.4 package, error correction L, no margin ---
# SF's print SDK draws route QRs with that package. Segments, version and mask
# are chosen as it chooses them, and the symbol is laid out here (no deps).
QR_RUNS = re.compile(r'([0-9]+)|([A-Z $%*+\-./:]+)|([^A-Z0-9 $%*+\-./:]+)')
QR_NUM, QR_ALNUM, QR_BYTE = 1, 2, 4
QR_CC_BITS = {QR_NUM: (10, 12, 14), QR_ALNUM: (9, 11, 13), QR_BYTE: (8, 16, 16)}
QR_ALNUM_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:'
# Error correction level L per version: (ec codewords per block, block count).
QR_EC_L = [None, (7, 1), (10, 1), (15, 1), (20, 1), (26, 1), (18, 2), (20, 2), (24, 2), (30, 2), (18, 4),
           (20, 4), (24, 4), (26, 4), (30, 4), (22, 6), (24, 6), (28, 6), (30, 6), (28, 7), (28, 8),
           (28, 8), (28, 9), (30, 9), (30, 10), (26, 12), (28, 12), (30, 12), (30, 13), (30, 14), (30, 15),
           (30, 16), (30, 17), (30, 18), (30, 19), (30, 19), (30, 20), (30, 21), (30, 22), (30, 24), (30, 25)]
QR_ECL_L_BITS = 1


def qr_size(version):
    return version * 4 + 17


def qr_raw_modules(version):
    result = (16 * version + 128) * version + 64
    if version >= 2:
        align = version // 7 + 2
        result -= (25 * align - 10) * align - 55
        if version >= 7:
            result -= 36
    return result


def qr_total_codewords(version):
    return qr_raw_modules(version) // 8


def qr_data_codewords(version):
    ec, blocks = QR_EC_L[version]
    return qr_total_codewords(version) - ec * blocks


def qr_data_bits(version):
    return 8 * qr_data_codewords(version)


def qr_bits(mode, length):
    if mode == QR_NUM:
        return 10 * (length // 3) + ((length % 3) * 3 + 1 if length % 3 else 0)
    if mode == QR_ALNUM:
        return 11 * (length // 2) + 6 * (length % 2)
    return 8 * length


def qr_cc(mode, version):
    return QR_CC_BITS[mode][0 if version < 10 else 1 if version < 27 else 2]


def qr_len(mode, data):
    return len(data.encode('utf-8')) if mode == QR_BYTE else len(data)


def qr_best_version(segments):
    for version in range(1, 41):
        if len(segments) == 1:
            mode, data = segments[0]
            usable = qr_data_bits(version) - qr_cc(mode, version) - 4
            capacity = {QR_NUM: usable * 3 // 10, QR_ALNUM: usable * 2 // 11}.get(mode, usable // 8)
            if qr_len(mode, data) <= capacity:
                return version
        elif sum(4 + qr_cc(mode, version) + qr_bits(mode, qr_len(mode, data)) for mode, data in segments) <= qr_data_bits(version):
            return version
    return None


def qr_segments(payload, version):
    # segments.fromString: each run may also go as a wider mode; the cheapest
    # path wins, ties to the first found, as dijkstrajs finds it.
    nodes = []
    for match in QR_RUNS.finditer(payload):
        data = match.group(0)
        if match.group(1):
            nodes.append([(QR_NUM, data, len(data)), (QR_ALNUM, data, len(data)), (QR_BYTE, data, len(data))])
        elif match.group(2):
            nodes.append([(QR_ALNUM, data, len(data)), (QR_BYTE, data, len(data))])
        else:
            nodes.append([(QR_BYTE, data, len(data.encode('utf-8')))])
    table, graph, prev = {}, {'start': {}}, ['start']
    for i, group in enumerate(nodes):
        current = []
        for j, node in enumerate(group):
            key = f'{i}{j}'
            current.append(key)
            table[key] = {'node': node, 'last': 0}
            graph[key] = {}
            for before in prev:
                if before in table and table[before]['node'][0] == node[0]:
                    last = table[before]['last']
                    graph[before][key] = qr_bits(node[0], last + node[2]) - qr_bits(node[0], last)
                    table[before]['last'] += node[2]
                else:
                    if before in table:
                        table[before]['last'] = node[2]
                    graph[before][key] = qr_bits(node[0], node[2]) + 4 + qr_cc(node[0], version)
        prev = current
    for before in prev:
        graph[before]['end'] = 0
    costs, came, queue = {'start': 0}, {}, [('start', 0)]
    while queue:
        here, cost = queue.pop(0)
        for there, step in graph.get(here, {}).items():
            if there not in costs or costs[there] > cost + step:
                costs[there] = cost + step
                queue.append((there, cost + step))
                queue.sort(key=lambda entry: entry[1])
                came[there] = here
    path, here = [], came.get('end')
    while here and here != 'start':
        path.append(table[here]['node'])
        here = came.get(here)
    merged = []
    for mode, data, _ in reversed(path):
        if merged and merged[-1][0] == mode:
            merged[-1] = (mode, merged[-1][1] + data)
        else:
            merged.append((mode, data))
    return merged


class BitBuffer:
    def __init__(self):
        self.bits = []

    def put(self, value, length):
        for i in range(length - 1, -1, -1):
            self.bits.append((value >> i) & 1)


def qr_encode_segment(buf, mode, data, version):
    buf.put(mode, 4)
    buf.put(qr_len(mode, data), qr_cc(mode, version))
    if mode == QR_NUM:
        for i in range(0, len(data), 3):
            group = data[i:i + 3]
            buf.put(int(group), len(group) * 3 + 1)
    elif mode == QR_ALNUM:
        for i in range(0, len(data) - 1, 2):
            buf.put(QR_ALNUM_CHARS.index(data[i]) * 45 + QR_ALNUM_CHARS.index(data[i + 1]), 11)
        if len(data) % 2:
            buf.put(QR_ALNUM_CHARS.index(data[-1]), 6)
    else:
        for byte in data.encode('utf-8'):
            buf.put(byte, 8)


def gf_mul(x, y):
    z = 0
    for i in range(7, -1, -1):
        z = (z << 1) ^ ((z >> 7) * 0x11D)
        z ^= ((y >> i) & 1) * x
    return z


def rs_divisor(degree):
    result = [0] * (degree - 1) + [1]
    root = 1
    for _ in range(degree):
        for j in range(degree):
            result[j] = gf_mul(result[j], root)
            if j + 1 < degree:
                result[j] ^= result[j + 1]
        root = gf_mul(root, 0x02)
    return result


def rs_remainder(data, divisor):
    result = [0] * len(divisor)
    for byte in data:
        factor = byte ^ result.pop(0)
        result.append(0)
        for i, coef in enumerate(divisor):
            result[i] ^= gf_mul(coef, factor)
    return result


def qr_codewords(segments, version):
    buf = BitBuffer()
    for mode, data in segments:
        qr_encode_segment(buf, mode, data, version)
    capacity = qr_data_bits(version)
    if len(buf.bits) > capacity:
        raise HalfPageError('label_unavailable')
    if len(buf.bits) + 4 <= capacity:
        buf.put(0, 4)
    while len(buf.bits) % 8:
        buf.bits.append(0)
    data = [int(''.join(map(str, buf.bits[i:i + 8])), 2) for i in range(0, len(buf.bits), 8)]
    pad = 0xEC
    while len(data) < capacity // 8:
        data.append(pad)
        pad ^= 0xEC ^ 0x11
    ec_len, blocks = QR_EC_L[version]
    total = qr_total_codewords(version)
    short_count = blocks - total % blocks
    short_len = total // blocks
    divisor = rs_divisor(ec_len)
    out_blocks, k = [], 0
    for i in range(blocks):
        size = short_len - ec_len + (0 if i < short_count else 1)
        block = data[k:k + size]
        k += size
        ecc = rs_remainder(block, divisor)
        if i < short_count:
            block = block + [None]
        out_blocks.append(block + ecc)
    result = []
    for i in range(len(out_blocks[0])):
        for j, block in enumerate(out_blocks):
            if i != short_len - ec_len or j >= short_count:
                result.append(block[i])
    return result


def qr_alignment(version):
    if version == 1:
        return []
    count = version // 7 + 2
    size = qr_size(version)
    step = 26 if size == 145 else math.ceil((size - 13) / (2 * count - 2)) * 2
    positions = [size - 7]
    for _ in range(1, count - 1):
        positions.append(positions[-1] - step)
    positions.append(6)
    return list(reversed(positions))


def qr_bch(value, poly, poly_bits):
    data = value << (poly_bits - 1)
    while data.bit_length() >= poly_bits:
        data ^= poly << (data.bit_length() - poly_bits)
    return (value << (poly_bits - 1)) | data


QR_MASKS = [
    lambda r, c: (r + c) % 2 == 0,
    lambda r, c: r % 2 == 0,
    lambda r, c: c % 3 == 0,
    lambda r, c: (r + c) % 3 == 0,
    lambda r, c: (r // 2 + c // 3) % 2 == 0,
    lambda r, c: (r * c) % 2 + (r * c) % 3 == 0,
    lambda r, c: ((r * c) % 2 + (r * c) % 3) % 2 == 0,
    lambda r, c: ((r * c) % 3 + (r + c) % 2) % 2 == 0,
]


class QrMatrix:
    def __init__(self, version):
        self.version = version
        self.size = qr_size(version)
        self.m = [[0] * self.size for _ in range(self.size)]
        self.reserved = [[False] * self.size for _ in range(self.size)]

    def set(self, r, c, dark, reserve=True):
        self.m[r][c] = 1 if dark else 0
        if reserve:
            self.reserved[r][c] = True

    def finder(self, r0, c0):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = r0 + dr, c0 + dc
                if 0 <= r < self.size and 0 <= c < self.size:
                    dark = (0 <= dr <= 6 and dc in (0, 6)) or (0 <= dc <= 6 and dr in (0, 6)) or (2 <= dr <= 4 and 2 <= dc <= 4)
                    self.set(r, c, dark)

    def function_patterns(self):
        size = self.size
        self.finder(0, 0)
        self.finder(size - 7, 0)
        self.finder(0, size - 7)
        for i in range(8, size - 8):
            self.set(6, i, i % 2 == 0)
            self.set(i, 6, i % 2 == 0)
        pos = qr_alignment(self.version)
        last = len(pos) - 1
        for i, r in enumerate(pos):
            for j, c in enumerate(pos):
                if (i == 0 and j == 0) or (i == 0 and j == last) or (i == last and j == 0):
                    continue
                for dr in range(-2, 3):
                    for dc in range(-2, 3):
                        self.set(r + dr, c + dc, max(abs(dr), abs(dc)) != 1)
        if self.version >= 7:
            bits = qr_bch(self.version, 0x1F25, 13)
            for i in range(18):
                dark = (bits >> i) & 1
                row, col = i // 3, i % 3 + size - 11
                self.set(row, col, dark)
                self.set(col, row, dark)
        self.format_info(0)

    def format_info(self, mask):
        size = self.size
        bits = qr_bch((QR_ECL_L_BITS << 3) | mask, 0x537, 11) ^ 0x5412
        for i in range(15):
            dark = (bits >> i) & 1
            if i < 6:
                self.set(i, 8, dark)
            elif i < 8:
                self.set(i + 1, 8, dark)
            else:
                self.set(size - 15 + i, 8, dark)
            if i < 8:
                self.set(8, size - i - 1, dark)
            elif i < 9:
                self.set(8, 15 - i - 1 + 1, dark)
            else:
                self.set(8, 15 - i - 1, dark)
        self.set(size - 8, 8, 1)

    def place(self, codewords):
        size = self.size
        bit_index, byte_index = 7, 0
        row, inc = size - 1, -1
        col = size - 1
        while col > 0:
            if col == 6:
                col -= 1
            while True:
                for c in range(2):
                    if not self.reserved[row][col - c]:
                        dark = False
                        if byte_index < len(codewords):
                            dark = ((codewords[byte_index] >> bit_index) & 1) == 1
                        self.m[row][col - c] = 1 if dark else 0
                        bit_index -= 1
                        if bit_index == -1:
                            byte_index += 1
                            bit_index = 7
                row += inc
                if row < 0 or row >= size:
                    row -= inc
                    inc = -inc
                    break
            col -= 2

    def apply_mask(self, mask):
        fn = QR_MASKS[mask]
        for r in range(self.size):
            for c in range(self.size):
                if not self.reserved[r][c] and fn(r, c):
                    self.m[r][c] ^= 1


def qr_penalty(m):
    # mask-pattern.js scores N1..N4.
    size, points = len(m), 0
    cols = [[m[r][c] for r in range(size)] for c in range(size)]
    for line in list(m) + cols:
        run, last, bits = 0, None, 0
        for i, cell in enumerate(line):
            if cell == last:
                run += 1
            else:
                points += 3 + run - 5 if run >= 5 else 0
                last, run = cell, 1
            bits = ((bits << 1) & 0x7FF) | int(cell)
            if i >= 10 and bits in (0x5D0, 0x05D):
                points += 40
        points += 3 + run - 5 if run >= 5 else 0
    points += 3 * sum(1 for r in range(size - 1) for c in range(size - 1) if m[r][c] + m[r][c + 1] + m[r + 1][c] + m[r + 1][c + 1] in (0, 4))
    dark = sum(sum(row) for row in m)
    return points + 10 * abs(math.ceil(dark * 100 / (size * size) / 5) - 10)


def qr_symbol(payload):
    raw = [(QR_NUM if m.group(1) else QR_ALNUM if m.group(2) else QR_BYTE, m.group(0)) for m in QR_RUNS.finditer(payload)]
    segments = qr_segments(payload, qr_best_version(raw) or 40)
    version = qr_best_version(segments)
    if not version:
        raise HalfPageError('label_unavailable')
    codewords = qr_codewords(segments, version)
    matrix = QrMatrix(version)
    matrix.function_patterns()
    matrix.place(codewords)
    best = None
    for mask in range(8):
        matrix.format_info(mask)
        matrix.apply_mask(mask)
        penalty = qr_penalty(matrix.m)
        matrix.apply_mask(mask)
        if best is None or penalty < best[0]:
            best = (penalty, mask)
    mask = best[1]
    matrix.format_info(mask)
    matrix.apply_mask(mask)
    return {'version': version, 'mask': mask, 'size': matrix.size, 'modules': matrix.m, 'segments': [[mode, data] for mode, data in segments]}


def make_qr_image(payload, box_w, box_h):
    symbol = qr_symbol(payload)
    n = symbol['size']
    img = Image.new('RGB', (n, n), 'white')
    pixels = img.load()
    for r, row in enumerate(symbol['modules']):
        for c, cell in enumerate(row):
            if cell:
                pixels[c, r] = (0, 0, 0)
    size = max(1, int(round(min(float(box_w or 0), float(box_h or 0)))))
    return img.resize((size, size), Image.Resampling.NEAREST)


def paste_qr(image, left, top, box_w, box_h, payload):
    if not payload or box_w < 1 or box_h < 1:
        return False
    qr = make_qr_image(payload, box_w, box_h)
    image.paste(qr, (int(round(left + (box_w - qr.width) / 2.0)), int(round(top + (box_h - qr.height) / 2.0))))
    return True


# --- Code 128 (B, switching to C for digit runs) ---
CODE128 = [
    '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
    '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
    '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
    '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
    '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
    '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
    '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
    '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
    '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
    '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
    '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
]
C128_START_B, C128_START_C, C128_TO_B, C128_TO_C, C128_STOP = 104, 105, 100, 99, 106


def code128_values(value):
    text = ''.join(ch for ch in str(value or '') if 32 <= ord(ch) <= 126) or '0'
    codes, mode, i, n = [], None, 0, len(text)
    while i < n:
        run = 0
        while i + run < n and text[i + run].isdigit():
            run += 1
        use_c = run >= (4 if i == 0 or i + run == n else 6)
        if use_c and run % 2 == 1:
            if mode != 'B':
                codes.append(C128_START_B if mode is None else C128_TO_B)
                mode = 'B'
            codes.append(ord(text[i]) - 32)
            i += 1
            run -= 1
        if use_c:
            if mode != 'C':
                codes.append(C128_START_C if mode is None else C128_TO_C)
                mode = 'C'
            for k in range(i, i + run, 2):
                codes.append(int(text[k:k + 2]))
            i += run
            continue
        if mode != 'B':
            codes.append(C128_START_B if mode is None else C128_TO_B)
            mode = 'B'
        codes.append(ord(text[i]) - 32)
        i += 1
    check = codes[0] + sum(code * index for index, code in enumerate(codes[1:], 1))
    return codes + [check % 103, C128_STOP]


def code128(value):
    return ''.join(CODE128[code] for code in code128_values(value))


def draw_bars(draw, left, top, width, height, bits):
    units = sum(int(part) for part in bits) or 1
    x = left
    bar = True
    for part in bits:
        span = width * int(part) / units
        if bar and span > 0 and height > 0:
            draw.rectangle([x, top, x + span, top + height], fill='black')
        x += span
        bar = not bar


# --- page-description items ---
SLOT_PAD_MM = 1.5
SLOT_MIN_PT = 5.0


def number(item, key, default=0.0):
    value = item.get(key) if isinstance(item, dict) else None
    if value is None or value == '':
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        raise HalfPageError('label_unavailable')


def stroke_width():
    return max(1, int(round(DPI / 72.0)))


# One text item in its box: halignment 0 left, 1 centre, 2 right. A line wider
# than the box shrinks first, then wraps; no text is dropped.
def slot_text(draw, item, left, top, box_w, color='#000000'):
    value = str(item.get('value') or '')
    if not value:
        return None
    pad = px(SLOT_PAD_MM)
    size = float(item.get('fontSize') or 10)
    font = load_font(size)
    lines = value.split('\n')

    def widest():
        return max(text_width(font, line) for line in lines)

    room = box_w - 2 * pad
    if room > 0:
        while size > SLOT_MIN_PT and widest() > room:
            size = max(SLOT_MIN_PT, size - 0.5)
            font = load_font(size)
        if widest() > room:
            lines = [part for line in lines for part in wrap_paragraph(line, font, room)]
    align = {1: 'center', 2: 'right'}.get(int(number(item, 'halignment')), 'left')
    x = left
    if align == 'center':
        x = left + (box_w - widest()) / 2.0
    elif align == 'right':
        x = left + box_w - pad - widest()
    draw.multiline_text((x, top), '\n'.join(lines), fill=color, font=font, align=align)
    return size


def draw_axis_line(draw, item):
    # height <= 0 is a horizontal rule, height > 0 a vertical one. Never diagonal.
    left = px(number(item, 'left'))
    top = px(number(item, 'top'))
    width = px(number(item, 'width'))
    height = number(item, 'height')
    color = item.get('color') or '#000000'
    thick = stroke_width()
    if height <= 0:
        if width > 0:
            draw.rectangle([left, top, left + width, top + thick], fill=color)
        return
    draw.rectangle([left, top, left + thick, top + px(height)], fill=color)


# --- images: inline base64, or HTTPS from SF hosts only (every redirect re-checked) ---
IMAGE_HOSTS = ('sf-express.com',)
IMAGE_MAX_BYTES = 2 * 1024 * 1024


def image_host_allowed(url):
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return False
    host = (parts.hostname or '').lower().rstrip('.')
    if parts.scheme != 'https' or not host or parts.username or parts.password:
        return False
    if parts.port not in (None, 443, 4431):
        return False
    return any(host == allowed or host.endswith('.' + allowed) for allowed in IMAGE_HOSTS)


def image_denied():
    return HalfPageError('label_image_host_denied', EXIT_IMAGE_HOST_DENIED)


class AllowlistRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not image_host_allowed(urllib.parse.urljoin(req.full_url, newurl)):
            raise image_denied()
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class ImageSource:
    def __init__(self, cache_dir=None):
        self.cache_dir = cache_dir
        self.memo = {}

    def cache_path(self, url):
        if not self.cache_dir:
            return None
        return os.path.join(self.cache_dir, hashlib.sha256(url.encode('utf-8')).hexdigest() + '.img')

    def fetch(self, url):
        if not image_host_allowed(url):
            raise image_denied()
        if url in self.memo:
            return self.memo[url]
        cached = self.cache_path(url)
        if cached and os.path.isfile(cached):
            data = Path(cached).read_bytes()
        else:
            opener = urllib.request.build_opener(AllowlistRedirect)
            try:
                with opener.open(urllib.request.Request(url, headers={'User-Agent': 'CourierMCP-label'}), timeout=10) as response:
                    if not image_host_allowed(response.geturl()):
                        raise image_denied()
                    data = response.read(IMAGE_MAX_BYTES + 1)
            except HalfPageError:
                raise
            except (urllib.error.URLError, OSError, ValueError):
                raise HalfPageError('label_image_unavailable')
            if len(data) > IMAGE_MAX_BYTES:
                raise HalfPageError('label_image_unavailable')
            if cached:
                os.makedirs(self.cache_dir, mode=0o700, exist_ok=True)
                write_private(cached, data)
        self.memo[url] = data
        return data

    def bytes_for(self, item):
        raw = str(item.get('value') or '').strip()
        if not raw:
            return None
        if re.match(r'^[a-z][a-z0-9+.-]*://', raw, re.I):
            return self.fetch(raw)
        if raw.startswith('data:'):
            if ',' not in raw or ';base64' not in raw.split(',', 1)[0]:
                return None
            raw = raw.split(',', 1)[1]
        try:
            return base64.b64decode(raw, validate=False)
        except ValueError:
            return None


def paint_image(image, draw, item, left, top, box_w, box_h, images):
    if box_w <= 0 or box_h <= 0:
        return
    data = images.bytes_for(item)
    if not data:
        return
    try:
        pasted = flatten_image(Image.open(io.BytesIO(data)))
        pasted = pasted.resize((max(1, int(round(box_w))), max(1, int(round(box_h)))))
        image.paste(pasted, (int(round(left)), int(round(top))))
    except Exception:
        draw.rectangle([left, top, left + box_w, top + box_h], outline='black', width=stroke_width())


def flatten_page(page):
    if not isinstance(page, dict):
        raise HalfPageError('label_unavailable')
    inner = page.get('page')
    if isinstance(inner, dict):
        return {**page, **inner}
    return page


def qr_payload(item):
    return str((item or {}).get('value') or '').strip()


def render_page(page, images):
    spec = flatten_page(page)
    width_mm = number(spec, 'width', 100) or 100
    height_mm = number(spec, 'height', 210) or 210
    if not (10 <= width_mm <= 300 and 10 <= height_mm <= 420):
        raise HalfPageError('label_size_required')
    image = Image.new('RGB', (max(1, px(width_mm)), max(1, px(height_mm))), 'white')
    draw = ImageDraw.Draw(image)
    for item in spec.get('items') or []:
        if not isinstance(item, dict):
            continue
        kind = item.get('type')
        left = px(number(item, 'left'))
        top = px(number(item, 'top'))
        box_w = px(number(item, 'width'))
        box_h = px(number(item, 'height'))
        color = item.get('color') or '#000000'
        if kind == 'text':
            slot_text(draw, item, left, top, box_w, color)
        elif kind == 'line':
            draw_axis_line(draw, item)
        elif kind == 'rectangle' and box_w > 0 and box_h > 0:
            if item.get('fill'):
                draw.rectangle([left, top, left + box_w, top + box_h], fill=color)
            else:
                draw.rectangle([left, top, left + box_w, top + box_h], outline=color, width=stroke_width())
        elif kind in ('barcode', 'qrcode'):
            if item.get('codeType') == 'qrcode' or kind == 'qrcode':
                payload = qr_payload(item)
                # A sheet with a blank QR never reaches paper.
                if not payload and box_w >= 1 and box_h >= 1:
                    raise HalfPageError('label_unavailable')
                paste_qr(image, left, top, box_w, box_h, payload)
                continue
            value = str(item.get('value') or '')
            if value and box_w >= 1 and box_h >= 1:
                draw_bars(draw, left, top, box_w, box_h, code128(value))
        elif kind == 'image':
            paint_image(image, draw, item, left, top, box_w, box_h, images)
    return image, width_mm, height_mm


def render_pages(pages, images):
    if not isinstance(pages, list) or not pages or len(pages) > 8:
        raise HalfPageError('label_unavailable')
    frames = [render_page(page, images) for page in pages]
    if len(frames) == 1:
        return frames[0]
    gap = px(2)
    width = max(frame[0].width for frame in frames)
    height = sum(frame[0].height for frame in frames) + gap * (len(frames) - 1)
    canvas = Image.new('RGB', (width, height), 'white')
    y = 0
    for image, _w, _h in frames:
        canvas.paste(image, ((width - image.width) // 2, y))
        y += image.height + gap
    return canvas, canvas.width / PX_PER_MM, canvas.height / PX_PER_MM


def read_pages(path):
    if not path or not os.path.isfile(path):
        raise HalfPageError('pages_required')
    try:
        payload = json.loads(Path(path).read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        raise HalfPageError('label_unavailable')
    pages = payload.get('pages') if isinstance(payload, dict) else None
    if not isinstance(pages, list) or not pages:
        raise HalfPageError('label_unavailable')
    return pages


# --- SF platform slip ---
# Every live SF cloud-print label carries one of these table grids and the logo
# images that grid's style prints, plus SF's own route QR text. A drawn page does
# not. Further grids load from the local trusted-grids file (0600, operator-owned).
SF_GRID_LOGOS = {
    'e190b1d1858d03cb0ed5ac9bc7848196420daa877587efb605a6531b9090b091': frozenset({
        '2565e5012c5b70c6047fd38c258f356e94061bedb98b10122f98bd956a3e4bcb',
        '28c1eb3c0d3ac4af353da2581bb9db004524229d14a043052ffd40a4da419d94',
        '3e0e82002bd103ee8051dede6754917684560b33c05eb5c23a0837687241a1f8',
        '6e9f81410529c43bb6faebd7a5c5e66a2347281fadd42ec49fa93bda4316dee0',
        '7da8a0a56a8f14e47f6ee99dbf60787cd70cbfdaf02ae4192af248e1ffe09ace',
    }),
    'ded0ecf1ce8d06eb6b0a84e697f7b274a7297ddea7e6b063b18fc7b1eaed2c68': frozenset({
        '2565e5012c5b70c6047fd38c258f356e94061bedb98b10122f98bd956a3e4bcb',
        '7da8a0a56a8f14e47f6ee99dbf60787cd70cbfdaf02ae4192af248e1ffe09ace',
        '639e9bd9a61d8703226022072b59237056a08b280301dd8451cd1044f969eb29',
        'b646e93fbdd0238a2938c9bffce5673d330eb0178f28d4a5d72904c2d0fde0bf',
    }),
}


def not_platform():
    return HalfPageError('label_not_platform')


def trusted_grids(path):
    grids = dict(SF_GRID_LOGOS)
    if path and os.path.isfile(path):
        try:
            extra = json.loads(Path(path).read_text(encoding='utf-8'))
        except (OSError, ValueError):
            raise not_platform()
        if not isinstance(extra, dict):
            raise not_platform()
        for grid, logos in extra.items():
            if re.fullmatch(r'[0-9a-f]{64}', str(grid)) and isinstance(logos, list):
                grids[grid] = frozenset(str(logo) for logo in logos if re.fullmatch(r'[0-9a-f]{64}', str(logo)))
    return grids


def sf_grid(items):
    lines = sorted([number(item, key) for key in ('left', 'top', 'width', 'height')] for item in items if item.get('type') == 'line')
    return hashlib.sha256(json.dumps(lines).encode()).hexdigest()


def sf_logos(items, images):
    found = set()
    for item in items:
        if item.get('type') == 'image' and item.get('value'):
            data = images.bytes_for(item)
            if data:
                found.add(hashlib.sha256(data).hexdigest())
    return found


def platform_waybill(pages, images, grids):
    if not isinstance(pages, list) or not pages:
        raise not_platform()
    waybills = set()
    qr_codes = []
    for page in pages:
        items = [item for item in (flatten_page(page).get('items') or []) if isinstance(item, dict)]
        logos = grids.get(sf_grid(items))
        if logos is None or not logos <= sf_logos(items, images):
            raise not_platform()
        waybills |= {str(item.get('value') or '') for item in items if item.get('type') == 'barcode' and str(item.get('codeType') or '').startswith('code128')}
        qr_codes += [qr_payload(item) for item in items if item.get('type') in ('barcode', 'qrcode') and (item.get('codeType') == 'qrcode' or item.get('type') == 'qrcode')]
    if len(waybills) != 1 or not re.fullmatch(r'SF[A-Z0-9]{8,20}', next(iter(waybills))):
        raise not_platform()
    waybill = next(iter(waybills))
    # SF's route QR names this waybill and carries SF's check code.
    if not qr_codes or not all(re.fullmatch(rf"MMM=\{{.*'k5':'{waybill}'.*'k7':'[0-9a-fA-F]+'\}}", code) for code in qr_codes):
        raise not_platform()
    return waybill


# --- JD portal PDF ---
# The merchant portal's label: one 100 mm square page, one embedded SimHei subset,
# Real JD portal 100x100 mm label PDFs share strict structural invariants:
# exact 100x100 mm page, no document metadata, 1-2 subsetted SimHei fonts,
# 3 vector /Form XObjects (2 barcodes + QR, plus optional /Image logo),
# JD waybill furniture text, and the exact waybill code in both parcel line and standalone line.
JD_PORTAL_REQUIRED_TEXT = (
    ('打印序號', '打印序号'),
    ('託寄物', '托寄物'),
    ('訂單號', '订单号'),
)


def pdf_reader(data):
    try:
        from pypdf import PdfReader
    except ImportError:
        raise HalfPageError('pypdf_missing')
    try:
        return PdfReader(io.BytesIO(data))
    except Exception:
        raise HalfPageError('label_unavailable')


def page_size_mm(page):
    rotation = int(page.rotation or 0) % 360
    box = page.cropbox
    width_pt, height_pt = float(box.width), float(box.height)
    if rotation in (90, 270):
        width_pt, height_pt = height_pt, width_pt
    return width_pt * 25.4 / 72.0, height_pt * 25.4 / 72.0


def jd_portal_code(data):
    reader = pdf_reader(data)
    try:
        page = reader.pages[0]
        width_mm, height_mm = page_size_mm(page)
        resources = page['/Resources']
        fonts = [font.get_object().get('/BaseFont') for font in resources['/Font'].values()]
        xobjs = [obj.get_object() for obj in resources['/XObject'].values()]
        text = page.extract_text() or ''
        metadata = reader.metadata
    except Exception:
        return None
    if metadata or abs(width_mm - 100) > 0.1 or abs(height_mm - 100) > 0.1:
        return None
    if not (1 <= len(fonts) <= 4) or any(not re.fullmatch(r'/[A-Z]{6}\+SimHei', str(f)) for f in fonts):
        return None
    form_count = sum(1 for obj in xobjs if obj.get('/Subtype') == '/Form')
    image_count = sum(1 for obj in xobjs if obj.get('/Subtype') == '/Image')
    if form_count != 3 or image_count > 2 or (form_count + image_count) != len(xobjs):
        return None
    if not all(any(word in text for word in variants) for variants in JD_PORTAL_REQUIRED_TEXT):
        return None
    match = re.search(r'^(JD[A-Z0-9]+)-\d+-\d+-', text, re.M)
    return match.group(1) if match and re.search(rf'^{match.group(1)}$', text, re.M) else None


def coarse(image, width_px, height_px):
    return image.width < width_px * 0.9 or image.height < height_px * 0.9


def raster_pdfium(data, width_px, height_px):
    import pypdfium2 as pdfium
    pdf = pdfium.PdfDocument(data)
    try:
        page = pdf[0]
        image = flatten_image(page.render(scale=DPI / 72.0).to_pil())
        page.close()
    finally:
        pdf.close()
    return None if coarse(image, width_px, height_px) else image


def raster_pdftoppm(pdf_path, width_px, height_px):
    tool = shutil.which('pdftoppm')
    if not tool:
        return None
    out_base = pdf_path[:-4]
    subprocess.run([tool, '-png', '-r', str(DPI), '-f', '1', '-l', '1', '-singlefile', pdf_path, out_base], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    image = flatten_image(Image.open(out_base + '.png'))
    return None if coarse(image, width_px, height_px) else image


def raster_sips(pdf_path, width_px, height_px):
    tool = shutil.which('sips')
    if not tool:
        return None
    out = pdf_path[:-4] + '.png'
    subprocess.run([tool, '-s', 'format', 'png', '-z', str(height_px), str(width_px), pdf_path, '--out', out], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)
    image = flatten_image(Image.open(out))
    return None if coarse(image, width_px, height_px) else image


# pypdfium2 -> pdftoppm -> sips. A raster under 0.9x the page's size at 254 dpi is
# too coarse to print a scannable barcode and is refused.
def rasterize_pdf(data, width_px, height_px):
    try:
        image = raster_pdfium(data, width_px, height_px)
        if image is not None:
            return image, 'pypdfium2'
    except Exception:
        pass
    with tempfile.TemporaryDirectory(prefix='couriermcp-pdf-') as tmp:
        pdf_path = os.path.join(tmp, 'label.pdf')
        write_private(pdf_path, data)
        for name, raster in (('pdftoppm', raster_pdftoppm), ('sips', raster_sips)):
            try:
                image = raster(pdf_path, width_px, height_px)
            except Exception:
                image = None
            if image is not None:
                return image, name
    raise HalfPageError('label_raster_unavailable')


def load_pdf(path):
    try:
        data = Path(path).read_bytes()
    except OSError:
        raise HalfPageError('label_required')
    if not data.startswith(b'%PDF-'):
        raise HalfPageError('label_unavailable')
    reader = pdf_reader(data)
    if not reader.pages:
        raise HalfPageError('label_unavailable')
    width_mm, height_mm = page_size_mm(reader.pages[0])
    if width_mm <= 0 or height_mm <= 0:
        raise HalfPageError('label_size_required')
    image, rasterizer = rasterize_pdf(data, max(1, px(width_mm)), max(1, px(height_mm)))
    return data, image, width_mm, height_mm, max(0, len(reader.pages) - 1), rasterizer


# --- verification ---
def left_half(sheet):
    return sheet.crop((0, 0, px(HALF_MM), px(A4_MM[1]))).convert('RGB')


# Blank and solid pages are not slips, whatever produced them.
def assert_inked(sheet):
    histogram = left_half(sheet).convert('L').histogram()
    dark = sum(histogram[:128]) / float(sum(histogram))
    if not 0.01 <= dark <= 0.6:
        raise not_platform()
    return round(dark, 4)


def sibling(sheet_path, name):
    return os.path.join(os.path.dirname(os.path.abspath(sheet_path)), name)


def sf_sources(sheet_path, waybill):
    return sibling(sheet_path, f'{waybill}-label.png'), sibling(sheet_path, f'{waybill}-pages.json')


def sf_platform_left(label_path, pages_path, images, grids):
    pages = read_pages(pages_path)
    waybill = platform_waybill(pages, images, grids)
    rendered, width_mm, height_mm = render_pages(pages, images)
    try:
        opened = Image.open(label_path)
        opened.load()
    except OSError:
        raise not_platform()
    label = flatten_image(opened)
    if label.size != rendered.size or label.tobytes() != rendered.tobytes():
        raise not_platform()
    return waybill, label, width_mm, height_mm, max(0, len(pages) - 1)


def open_sheet(path):
    try:
        sheet = Image.open(path)
        sheet.load()
        mark = sheet.info.get(HALF_PAGE_KEY)
        slip = json.loads(sheet.info.get(SLIP_KEY) or '{}')
    except (OSError, ValueError):
        raise HalfPageError('half_page_required')
    if mark != HALF_PAGE_VALUE or sheet.size != (px(A4_MM[0]), px(A4_MM[1])) or not isinstance(slip, dict):
        raise HalfPageError('half_page_required')
    return sheet, slip


# A sheet counts only if its source still sits beside it and rebuilds its left half.
def verify_sheet(path, expected, carrier, images, grids):
    sheet, slip = open_sheet(path)
    if slip.get('courier') != carrier or slip.get('id') != expected:
        raise not_platform()
    if os.path.basename(path) != f'{expected}-half-page.png':
        raise HalfPageError('half_page_required')
    if carrier == 'sf':
        waybill, label, width_mm, height_mm, _extra = sf_platform_left(*sf_sources(path, expected), images, grids)
        built, _meta = compose_sheet(label, width_mm, height_mm, '', fit='native')
    elif carrier == 'jd':
        data, image, width_mm, height_mm, _extra, _r = load_pdf(sibling(path, f'{expected}-label.pdf'))
        waybill = jd_portal_code(data)
        built, _meta = compose_sheet(image, width_mm, height_mm, '', fit='fit-half')
    else:
        raise HalfPageError('unsupported_carrier')
    if waybill != expected or left_half(built).tobytes() != left_half(sheet).tobytes():
        raise not_platform()
    return {'ok': True, 'verified': True, 'carrier': carrier, 'waybillNo': expected, 'inkRatio': assert_inked(sheet)}


def packing_start_pt(options):
    if 'packing' in options:
        try:
            data = json.loads(Path(options['packing']).read_text(encoding='utf-8-sig'))
            if isinstance(data, dict) and data.get('largePrint'):
                return 16.0
        except (OSError, ValueError):
            pass
    return TEXT_START_PT


def compose_sf(options, images, grids):
    label_path, pages_path, out = options.get('label'), options.get('pages'), options['out']
    if not label_path or not pages_path:
        raise HalfPageError('label_required')
    waybill, label, width_mm, height_mm, extra = sf_platform_left(label_path, pages_path, images, grids)
    label_expected, pages_expected = sf_sources(out, waybill)
    if os.path.abspath(label_path) != label_expected or os.path.abspath(pages_path) != pages_expected or os.path.basename(out) != f'{waybill}-half-page.png':
        raise not_platform()
    sheet, meta = compose_sheet(label, width_mm, height_mm, sheet_text(options), fit='native', start_pt=packing_start_pt(options))
    meta.update({'extraPages': extra, 'labelOrientation': 'upright', 'slip': 'sf-cloud-print'})
    return waybill, sheet, meta, {'courier': 'sf', 'class': 'sf-cloud-print', 'id': waybill}


def compose_jd(options):
    label_path, out = options.get('label'), options['out']
    if not label_path:
        raise HalfPageError('label_required')
    data, image, width_mm, height_mm, extra, rasterizer = load_pdf(label_path)
    waybill = jd_portal_code(data)
    if not waybill:
        raise not_platform()
    if os.path.abspath(label_path) != sibling(out, f'{waybill}-label.pdf') or os.path.basename(out) != f'{waybill}-half-page.png':
        raise not_platform()
    sheet, meta = compose_sheet(image, width_mm, height_mm, sheet_text(options), fit='fit-half', start_pt=packing_start_pt(options))
    meta.update({'extraPages': extra, 'rasterizer': rasterizer, 'slip': 'jd-portal-pdf'})
    return waybill, sheet, meta, {'courier': 'jd', 'class': 'jd-portal-pdf', 'id': waybill}


def parse_args(argv):
    out = {}
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == '--geometry':
            out['geometry'] = True
            index += 1
            continue
        if not arg.startswith('--') or index + 1 >= len(argv):
            raise HalfPageError('usage')
        out[arg[2:]] = argv[index + 1]
        index += 2
    return out


def emit(payload):
    json.dump(payload, sys.stdout, ensure_ascii=False, sort_keys=True)
    sys.stdout.write('\n')


def main(argv):
    options = parse_args(argv)
    images = ImageSource(options.get('image-cache'))
    if options.get('geometry'):
        return emit(geometry())
    if 'qr-matrix' in options:
        symbol = qr_symbol(options['qr-matrix'])
        return emit({'version': symbol['version'], 'mask': symbol['mask'], 'size': symbol['size'], 'segments': symbol['segments'],
                     'bits': ''.join(str(cell) for row in symbol['modules'] for cell in row)})
    if 'check-image-url' in options:
        if not image_host_allowed(options['check-image-url']):
            raise image_denied()
        return emit({'ok': True, 'allowed': True})
    if 'code128' in options:
        return emit({'values': code128_values(options['code128']), 'pattern': code128(options['code128'])})
    if Image is None:
        raise HalfPageError('pillow_missing')
    grids = trusted_grids(options.get('trusted-grids'))
    if 'verify-sheet' in options:
        return emit(verify_sheet(options['verify-sheet'], options.get('id'), options.get('carrier'), images, grids))
    out = options.get('out')
    if not out:
        raise HalfPageError('preview_path_required')
    if 'render-pages' in options:
        image, width_mm, height_mm = render_pages(read_pages(options['render-pages']), images)
        write_private(out, png_bytes(image))
        return emit({'ok': True, 'labelPx': [image.width, image.height], 'labelMm': [round(width_mm, 3), round(height_mm, 3)]})
    carrier = options.get('carrier')
    if carrier == 'sf':
        waybill, sheet, meta, slip = compose_sf(options, images, grids)
    elif carrier == 'jd':
        waybill, sheet, meta, slip = compose_jd(options)
    else:
        raise HalfPageError('unsupported_carrier')
    meta['inkRatio'] = assert_inked(sheet)
    meta['sheetSha256'] = write_sheet(sheet, out, slip)
    meta.update({'ok': True, 'carrier': carrier, 'waybillNo': waybill})
    emit(meta)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except HalfPageError as error:
        print(error.code, file=sys.stderr)
        raise SystemExit(error.exit_code)
    except Exception:
        print('label_unavailable', file=sys.stderr)
        raise SystemExit(EXIT_REFUSED)
