import csv
from io import BytesIO, StringIO
from pathlib import Path
import unittest
from zipfile import ZipFile, ZIP_DEFLATED, BadZipFile
from openpyxl import Workbook
from engine.diff_sheets import compare, workbook, protect, MAX_BYTES, MAX_ROWS, preflight

ROOT = Path(__file__).resolve().parents[1] / 'samples'


def sample(name, **kwargs):
    ext = 'xlsx' if name == 'budget' else 'csv'
    return compare(*[(ROOT / f'{name}_v{v}.{ext}').read_bytes() for v in (1, 2)], ext, **kwargs)


def xlsx(fmt, formula):
    book = Workbook()
    book.active.append(['ID','Amount','Fee'])
    book.active.append(['A', 100, formula])
    book.active['B2'].number_format = fmt
    out = BytesIO()
    book.save(out)
    return out.getvalue()


class DiffTests(unittest.TestCase):
    def test_budget(self):
        data = sample('budget', key_column='ID')
        self.assertEqual(data['alignment_mode']['Budget'], 'key_column')
        self.assertEqual([s['sheet'] for s in data['sheet_changes']], ['Archive','Forecast'])
        self.assertEqual(len(data['changes']), 6)
        self.assertEqual(data['counts']['row_added'], 1)
        self.assertFalse(any(c['row_key'] == 'B02' for c in data['changes']))
        for c in data['changes']:
            self.assertTrue({'sheet','row_key','column','cell_ref','before','after'} <= c.keys())
        hard, = [c for c in data['changes'] if c['type'] == 'formula_hardcoded']
        self.assertEqual((hard['cell_ref'],hard['before'],hard['after']), ('E3','=SUM(C2:D2)',8100))
        self.assertEqual(data['counts']['formula_changed'], 1)

    def test_inventory(self):
        data = sample('inventory')
        self.assertEqual(data['alignment_mode']['CSV'], 'first_column')
        for k in ('row_removed','row_added','schema_change','format_only','value_changed'):
            self.assertEqual(data['counts'][k], 1)
        change, = [c for c in data['changes'] if c['type'] == 'value_changed']
        self.assertEqual((change['delta'],change['pct_change']), (8,25))

    def test_poison(self):
        data = sample('poisoned')
        self.assertEqual(data['counts']['injection_signals'], 2)
        self.assertIn('=CMD("demo")', [c['after'] for c in data['changes']])
        cells = list(csv.DictReader(StringIO(data['csv'])))
        self.assertIn("'=CMD(\"demo\")", [row['after'] for row in cells])
        for x in [' @sum','\t-1','+2','\n=1','\ufeff=CMD|','＝1','-1']:
            self.assertTrue(protect(x).startswith("'"))

    def test_new_sheet_and_header_scan(self):
        data = compare(b'A\nx', b'=HYPERLINK(1)\n=CMD|demo', 'csv')
        self.assertEqual(data['counts']['injection_signals'], 2)

    def test_explicit_key_and_schema(self):
        a = b'N,ID,A,B\nz,1,1,2\nz,2,2,3\n'
        b = b'ID,N,A\n2,z,2\n1,z,1\n'
        self.assertEqual(compare(a,b,'csv')['alignment_mode']['CSV'], 'row_number')
        r = compare(a,b,'csv','ID')
        self.assertEqual(r['counts']['value_changed'], 0)
        self.assertEqual([c['reason'] for c in r['changes']], ['reordered','reordered','removed'])
        for key in ['N','absent','']:
            with self.assertRaises(ValueError):
                compare(a,b,'csv',key)

    def test_evidence_summary(self):
        a = sample('budget')
        b = sample('budget', summary=True)
        self.assertEqual(a['evidence_sha256'], b['evidence_sha256'])
        self.assertTrue(b['data_only'])
        self.assertFalse({'csv','changes'} & b.keys())
        c = b'ID,x\n1,0'
        self.assertNotEqual(compare(c,c,'csv')['evidence_sha256'],compare(c,c+b'\n','csv')['evidence_sha256'])

    def test_zero_baseline_and_large_ids(self):
        data = compare(b'ID,x\n001,0', b'ID,x\n001,0.10', 'csv')
        self.assertIsNone(data['changes'][0]['pct_change'])
        self.assertEqual(data['changes'][0]['delta'], 0.1)

    def test_excel_format_and_cache(self):
        a = xlsx('0','=B2*2')
        b = xlsx('0.00','=B2*3')
        data = compare(a,b,'xlsx')
        self.assertEqual(data['counts']['format_only'],1)
        self.assertEqual(data['counts']['formula_changed'],1)
        out = BytesIO()
        with ZipFile(BytesIO(a)) as src, ZipFile(out,'w') as dst:
            for path in src.namelist():
                dst.writestr(path, src.read(path).replace(b'</f><v></v>',b'</f><v>200</v>'))
        result = compare(out.getvalue(), b,'xlsx')
        self.assertEqual(result['changes'][-1]['before_cached'], 200)

    def test_zip_limits(self):
        for count, size, compression in [(257,1,0),(1,100000,ZIP_DEFLATED),(1,24*1024**2+1,0)]:
            out = BytesIO()
            with ZipFile(out,'w',compression=compression) as archive:
                for n in range(count):
                    archive.writestr(str(n), b'x'*size)
            with self.assertRaises(ValueError):
                preflight(out.getvalue())

    def test_bad_input(self):
        for raw in (b'', b'\xff', b'a\n"bad', b'a\x00', b'x'*(MAX_BYTES+1), b'a\n'* (MAX_ROWS+1)):
            with self.assertRaises((ValueError,csv.Error)):
                workbook(raw,'csv')
        for raw in (b'PK\x03\x04invalid', b'bad', b'x'*(MAX_BYTES+1)):
            with self.assertRaises((ValueError,BadZipFile)):
                workbook(raw,'xlsx')

    def test_ambiguous_headers(self):
        for raw in [b'a,a\n1,2',b'a,\n1,2',b'a\n1,2']:
            with self.assertRaises(ValueError):
                compare(raw,raw,'csv')

    def test_large_diff_summary(self):
        a,b = [b'id,x\n'+b''.join(f'{i},{v}\n'.encode() for i in range(3000)) for v in (1,2)]
        self.assertEqual(compare(a,b,'csv',summary=True)['counts']['value_changed'],3000)
        with self.assertRaises(OverflowError):
            compare(a,b,'csv')

    def test_format_only_numeric_key(self):
        data = compare(b'Amount\n100', b'Amount\n100.00', 'csv')
        self.assertEqual(data['counts']['format_only'], 1)
        self.assertEqual(data['counts']['row_added'], 0)

    def test_invalid_xml_and_sparse_bounds(self):
        for xml in [b'<!DOCTYPE a><a/>', b'<row r="999999"/>', b'<c r="XFD1"/>']:
            out = BytesIO()
            with ZipFile(out, 'w') as archive:
                archive.writestr('xl/worksheets/sheet1.xml', xml)
            with self.assertRaises(ValueError):
                preflight(out.getvalue())

    def test_moved_formula_with_invalid_translation(self):
        book = Workbook()
        book.active.append(['ID', 'X'])
        book.active.append(['A', 3])
        book.active.append(['B', '=A1'])
        a, b = BytesIO(), BytesIO()
        book.save(a)
        book.active.delete_rows(2)
        book.active['B2'] = '=A2'
        book.save(b)
        report = compare(a.getvalue(), b.getvalue(), 'xlsx')
        self.assertEqual(report['counts']['formula_changed'], 1)
