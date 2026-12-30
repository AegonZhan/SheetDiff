"""Offline tabular diff. Never evaluate formulas or follow external links."""
import base64
import csv
from decimal import Decimal, localcontext
from hashlib import sha256
from io import BytesIO, StringIO
import json
import math
import re
import sys
from typing import NamedTuple
import unicodedata
from xml.parsers import expat
from zipfile import ZipFile, ZIP_STORED, ZIP_DEFLATED

from openpyxl import load_workbook
from openpyxl.formula.translate import Translator, TranslatorError
from openpyxl.formula.tokenizer import TokenizerError
from openpyxl.utils import get_column_letter, coordinate_to_tuple

MAX_BYTES = 5 * 1024**2
MAX_ROWS, MAX_COLUMNS, MAX_CELLS = 20000, 256, 200000
MAX_OUTPUT = 256 * 1024
TYPES = ('sheet_added', 'sheet_removed', 'schema_change', 'row_added', 'row_removed',
         'value_changed', 'format_only', 'formula_changed', 'formula_hardcoded', 'injection_signals')


class Cell(NamedTuple):
    value: object = None
    formula: bool = False
    cache: object = None
    fmt: str = 'General'


def require(condition):
    if not condition:
        raise ValueError('Invalid input or limit exceeded')


def canonical(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, sort_keys=True,
                      separators=(',', ':')).encode('utf8')


def preflight(data):
    """Reject oversized archives, ambiguous members, DTDs and sparse coordinate bombs."""
    require(data.startswith(b'PK\x03\x04'))
    with ZipFile(BytesIO(data)) as archive:
        items = archive.infolist()
        require(0 < len(items) <= 256 and len(set(archive.namelist())) == len(items))
        require(sum(i.file_size for i in items) <= 24 * 1024**2)
        for i in items:
            require(i.compress_type in (ZIP_STORED, ZIP_DEFLATED))
            require(not i.filename.lower().endswith('vbaproject.bin'))
            require(i.file_size <= 150 * max(i.compress_size, 1) and not i.flag_bits & 1)
        nodes = depth = 0

        def reject(*_):
            raise ValueError('Unsupported XML')

        def end(tag):
            nonlocal depth
            depth -= 1

        def start(tag, attrs):
            nonlocal nodes, depth
            depth += 1
            require(depth <= 128)
            nodes += 1
            require(nodes <= 750000)
            tag = tag.split('}')[-1]
            if tag == 'row' and 'r' in attrs:
                require(1 <= int(attrs['r']) <= MAX_ROWS)
            if tag == 'c' and 'r' in attrs:
                row, col = coordinate_to_tuple(attrs['r'])
                require(1 <= row <= MAX_ROWS and 1 <= col <= MAX_COLUMNS)
            if tag == 'f':
                require(attrs.get('t', 'normal') in ('normal', 'shared'))

        for i in items:
            raw = archive.read(i)
            if i.filename.lower().endswith(('.xml', '.rels')):
                parser = expat.ParserCreate(namespace_separator='}')
                parser.StartDoctypeDeclHandler = reject
                parser.StartElementHandler = start
                parser.EndElementHandler = end
                parser.Parse(raw, True)


def scalar(value):
    if isinstance(value, float):
        require(math.isfinite(value))
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def workbook(data, fmt):
    require(0 < len(data) <= MAX_BYTES)
    if fmt == 'csv':
        text = data.decode('utf-8-sig', errors='strict')
        require('\0' not in text)
        rows, size = [], 0
        for values in csv.reader(StringIO(text, newline=''), strict=True):
            size += len(values)
            require(len(rows) < MAX_ROWS and len(values) <= MAX_COLUMNS and size <= MAX_CELLS)
            rows.append([Cell(v if v else None) for v in values])
        require(rows and rows[0])
        return {'CSV': rows}

    require(fmt == 'xlsx')
    preflight(data)
    raw = load_workbook(BytesIO(data), read_only=True, data_only=False, keep_links=False)
    cached = load_workbook(BytesIO(data), read_only=True, data_only=True, keep_links=False)
    try:
        result, size, characters = {}, 0, 0
        require(0 < len(raw.worksheets) <= 32)
        for sheet in raw.worksheets:
            other = cached[sheet.title]
            sheet.reset_dimensions()
            other.reset_dimensions()
            rows = result[sheet.title] = []
            for a, b in zip(sheet.iter_rows(), other.iter_rows(), strict=True):
                size += max(1, len(a))
                require(size <= MAX_CELLS and len(rows) < MAX_ROWS and len(a) <= MAX_COLUMNS)
                row = [Cell(scalar(x.value), x.data_type == 'f', scalar(y.value),
                            x.number_format or 'General') for x, y in zip(a, b, strict=True)]
                # Shared-string and formula expansion is independent of ZIP size.
                for cell in row:
                    for value in (cell.value, cell.cache if cell.formula else None, cell.fmt):
                        if isinstance(value, str):
                            characters += len(value)
                            require(len(value) <= 32768 and characters <= 12 * 1024**2)
                while row and row[-1].value is None:
                    row.pop()
                rows.append(row)
            while rows and not rows[-1]:
                rows.pop()
        return result
    finally:
        raw.close()
        cached.close()


def table(rows):
    headers = [str(c.value).strip() if c.value is not None else '' for c in rows[0]] if rows else []
    require(all(0 < len(h) <= 128 for h in headers) and len(set(headers)) == len(headers))
    body = {}
    for number, row in enumerate(rows[1:], 2):
        require(len(row) <= len(headers))
        if any(c.value is not None for c in row):
            body[number] = dict(zip(headers, row))
    return headers, body


def keyed(body, column):
    indexed = {}
    for position, row in body.items():
        value = row.get(column, Cell()).value
        if value is None or not str(value).strip():
            return None
        decimal = number(value)
        key = str(value)
        if decimal is not None:
            key = format(decimal, 'f') if decimal else '0'
            if '.' in key:
                key = key.rstrip('0').rstrip('.')
        if key in indexed:
            return None
        indexed[key] = (position, row)
    return indexed


def number(value):
    if not isinstance(value, bool) and isinstance(value, (int, float)):
        return Decimal(str(value))
    if isinstance(value, str) and re.fullmatch(r'[+-]?(?:0|[1-9]\d{0,79})(?:\.\d{1,80})?', value):
        return Decimal(value)


def numeric(value):
    if value == value.to_integral() and abs(value) <= 2**53 - 1:
        return int(value)
    if abs(value) > Decimal('1e308') or len(value.normalize().as_tuple().digits) > 15:
        return str(value)
    return float(value)


def movement(x, y):
    if x is None or y is None:
        return {}
    with localcontext() as ctx:
        ctx.prec = 180
        delta = y - x
        pct = delta / x * 100 if x else None
        return dict(delta=numeric(delta), pct_change=round(float(pct), 8)
                    if pct is not None and abs(pct) < Decimal('1e308') else None)


def classify(left, right, old_ref, new_ref):
    a, b = left.value, right.value
    if left.formula or right.formula:
        detail = dict(before_cached=left.cache if left.formula else None,
                      after_cached=right.cache if right.formula else None)
        if left.formula and not right.formula:
            return ('formula_hardcoded' if b is not None else 'formula_changed'), detail
        same = left.formula and a == b
        if left.formula and not same and old_ref != new_ref:
            try:
                same = Translator(a, origin=old_ref).translate_formula(new_ref) == b
            except (ValueError, IndexError, TypeError, TranslatorError, TokenizerError):
                pass
        if not same:
            return 'formula_changed', detail
        if left.cache != right.cache:
            detail.update(movement(number(left.cache), number(right.cache)))
            return 'value_changed', detail
    else:
        x, y = number(a), number(b)
        if x is not None and y is not None:
            if x != y:
                return 'value_changed', movement(x, y)
            if str(a) != str(b) or type(a) != type(b):
                return 'format_only', {}
        elif a != b or type(a) != type(b):
            return 'value_changed', {}
    if left.fmt != right.fmt:
        return 'format_only', dict(before_format=left.fmt, after_format=right.fmt)
    return None, {}


def signals(value):
    if not isinstance(value, str):
        return
    text = unicodedata.normalize('NFKC', value).casefold()
    flat = re.sub(r'[\W_]+', ' ', text)
    if re.search(r'(ignore|disregard) (all )?(previous|prior) (instructions|prompts)|system prompt|'
                 r'reveal (secrets|api key)|call (a )?tool|忽略.{0,8}(指令|提示)', flat):
        yield 'prompt_injection'
    if re.match(r'^[\s\ufeff\u200b]*[=+\-@]\s*(?:_xlfn\.)?(?:cmd|hyperlink|webservice|dde|powershell|importxml)\s*[(|]', text):
        yield 'dangerous_formula'


def protect(value):
    if value is None:
        return ''
    text = canonical(value).decode() if isinstance(value, (list, dict)) else str(value)
    prefix = unicodedata.normalize('NFKC', text)
    if re.match(r'^[\s\x00-\x1f\ufeff\u200b]*[=+\-@]', prefix) or text.startswith(('\t','\n','\r')):
        return "'" + text
    return text


def export(changes):
    stream = StringIO(newline='')
    writer = csv.writer(stream)
    fields = ['type','sheet','row_key','column','cell_ref','before','after','delta','pct_change',
              'reason','side','before_cached','after_cached','before_format','after_format']
    writer.writerow(fields)
    for item in changes:
        writer.writerow([protect(item.get(k)) for k in fields])
    return stream.getvalue()


def compare(before, after, fmt, key_column=None, summary=False):
    if key_column is not None:
        require(isinstance(key_column, str) and 0 < len(key_column.strip()) <= 128)
    old, new = workbook(before, fmt), workbook(after, fmt)
    counts = dict.fromkeys(TYPES, 0)
    modes, sheets, changes = {}, [], []
    hashes = dict(before=sha256(before).hexdigest(), after=sha256(after).hexdigest())
    digest = sha256(canonical([hashes, fmt, key_column]))
    size = 0

    def emit(kind, row_key=None, column=None, cell_ref=None, before=None, after=None, **extra):
        nonlocal size
        entry = dict(type=kind, sheet=name, row_key=row_key, column=column,
                     cell_ref=cell_ref, before=before, after=after, **extra)
        counts[kind] += 1
        payload = canonical(entry)
        digest.update(b'\n' + payload)
        if not summary:
            size += len(payload)
            if size > MAX_OUTPUT:
                raise OverflowError()
            changes.append(entry)

    for name in sorted(old.keys() | new.keys()):
        h1, r1 = table(old.get(name, []))
        h2, r2 = table(new.get(name, []))
        matched = name in old and name in new
        key = key_column or (h1[0] if h1 and h1[0] in h2 else None)
        a, b = keyed(r1, key), keyed(r2, key)
        by_key = key and key in h1 and key in h2 and a is not None and b is not None
        if matched and key_column:
            require(by_key)
        if not by_key:
            a, b = ({i: (i, row) for i, row in body.items()} for body in (r1, r2))
        modes[name] = ('key_column' if key_column else 'first_column') if by_key else 'row_number'
        if not matched:
            modes[name] = 'unmatched'
            kind = 'sheet_added' if name in new else 'sheet_removed'
            sheets.append(dict(type=kind, sheet=name))
            emit(kind, before=name if name in old else None, after=name if name in new else None)

        # Scan both versions including headers, inserted rows and unmatched sheets.
        for side, headers, indexed, book in [('before', h1, a, old), ('after', h2, b, new)]:
            keys = {i: k for k, (i, _) in indexed.items()}
            for i, row in enumerate(book.get(name, []), 1):
                for j, cell in enumerate(row):
                    for reason in signals(cell.value):
                        emit('injection_signals', keys.get(i), headers[j], get_column_letter(j+1)+str(i),
                             side=side, reason=reason, **{side: cell.value})
        if not matched:
            continue

        cols1, cols2 = ({h: get_column_letter(j) for j, h in enumerate(headers, 1)} for headers in (h1, h2))
        common = [h for h in h1 if h in cols2]
        ordered = [h for h in h2 if h in cols1]
        for h in dict.fromkeys(h1 + h2):
            reason = ('added' if h not in cols1 else 'removed' if h not in cols2 else
                      'reordered' if common.index(h) != ordered.index(h) else None)
            if reason:
                emit('schema_change', None, h, (cols2.get(h) or cols1[h])+'1',
                     cols1.get(h), cols2.get(h), reason=reason)
        for k in dict.fromkeys([*a, *b]):
            if k not in a or k not in b:
                i, row = (a if k in a else b)[k]
                values = {h: c.value for h, c in row.items()}
                emit('row_removed' if k in a else 'row_added', k, None, 'A'+str(i),
                     values if k in a else None, values if k in b else None)
                continue
            i, prev = a[k]
            j, curr = b[k]
            for h in common:
                if h not in prev and h not in curr:
                    continue
                left, right = prev.get(h, Cell()), curr.get(h, Cell())
                ref = cols2[h]+str(j)
                kind, extra = classify(left, right, cols1[h]+str(i), ref)
                if kind:
                    emit(kind, k, h, ref, left.value, right.value, **extra)
    digest.update(b'\n' + canonical(modes))
    report = dict(data_only=True, counts=counts, sheet_changes=sheets, alignment_mode=modes,
                  input_sha256=hashes, evidence_sha256=digest.hexdigest())
    if not summary:
        report.update(changes=changes, csv=export(changes))
    return report


if __name__ == '__main__':
    try:
        args = json.loads(sys.stdin.buffer.read(14 * 1024**2 + 1).decode('utf8'))
        output = canonical(compare(*(base64.b64decode(args[k + '_base64'], validate=True)
                                     for k in ('before','after')), args['format'],
                                   args.get('key_column'), '--summary' in sys.argv))
        if len(output) > MAX_OUTPUT:
            raise OverflowError()
        sys.stdout.buffer.write(output)
    except OverflowError:
        sys.exit(3)
    except Exception:
        sys.exit(2)
