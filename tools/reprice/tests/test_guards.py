"""Offline tests for the reprice apply guards (audit S-4).

No network: urlopen is patched before import so the import-time spot fetch
fails, and a dummy token is set so the module loads.
Run: python3 -m unittest discover -s tools/reprice/tests
"""
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from datetime import date, timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', 'reprice.py')


def load():
    env = {'SHOPIFY_ADMIN_TOKEN': 'dummy-test-token', 'PUBLIC_STORE_DOMAIN': 'test.invalid'}
    with mock.patch.dict(os.environ, env), \
            mock.patch('urllib.request.urlopen', side_effect=OSError('offline test')), \
            mock.patch.object(sys, 'argv', ['reprice.py']):
        spec = importlib.util.spec_from_file_location('reprice_under_test', SRC)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    return mod


rp = load()


def row(old, new):
    return {'product': 'Rope', 'variant_sku': 'R-20', 'old_price': old, 'new_price': new}


class SpotGuard(unittest.TestCase):
    def test_import_offline_leaves_spot_unset(self):
        self.assertIsNone(rp.SPOT_CAD)

    def test_bounds(self):
        self.assertEqual(rp.check_spot(5600), [])
        self.assertTrue(rp.check_spot(560))      # 10x too low
        self.assertTrue(rp.check_spot(56000))    # 10x too high

    def test_change_vs_last_run(self):
        self.assertEqual(rp.check_spot(5700, last_spot=5600), [])
        self.assertTrue(rp.check_spot(6200, last_spot=5600))

    def test_last_applied_spot_reads_recent_manifest_only(self):
        with tempfile.TemporaryDirectory() as d:
            old = date.today() - timedelta(days=30)
            with open(os.path.join(d, f'reprice-manifest-{old}.json'), 'w') as f:
                json.dump({'spot_cad_oz': 4000}, f)
            self.assertIsNone(rp.last_applied_spot(d))
            with open(os.path.join(d, f'reprice-manifest-{date.today()}.json'), 'w') as f:
                json.dump({'spot_cad_oz': 5600}, f)
            self.assertEqual(rp.last_applied_spot(d), 5600)


class RowGuard(unittest.TestCase):
    def test_small_moves_pass(self):
        self.assertEqual(rp.check_rows([row(1000, 1029), row(1000, 979)]), [])

    def test_large_move_fails(self):
        self.assertEqual(len(rp.check_rows([row(1000, 1029), row(1000, 99)])), 1)

    def test_ceiling(self):
        self.assertEqual(len(rp.check_rows([row(0, 250000)])), 1)


class ApplyAborts(unittest.TestCase):
    def test_apply_refuses_before_any_write(self):
        product = {
            'id': 'gid://shopify/Product/1', 'title': 'Rope 10k', 'tags': [], 'status': 'ACTIVE',
            'karat': {'value': '10k'}, 'construction': None,
            'variants': {'edges': [{'node': {
                'id': 'gid://shopify/ProductVariant/1', 'sku': 'R-20', 'price': '50.00',
                'selectedOptions': [{'name': 'Length', 'value': '20"'}], 'vendorSku': None,
                'inventoryItem': {'measurement': {'weight': {'value': 10, 'unit': 'GRAMS'}}},
            }}]},
        }
        calls = []

        def fake_gql(query, variables=None):
            calls.append(query)
            if 'currencyCode' in query:
                return {'data': {'shop': {'currencyCode': 'CAD'}}}
            if 'mutation' in query:
                raise AssertionError('guard let a write through')
            return {'data': {'products': {'edges': [{'cursor': 'c', 'node': product}],
                                          'pageInfo': {'hasNextPage': False}}}}

        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(rp, 'gql', fake_gql), \
                mock.patch.object(rp, 'fetch_vendor', return_value=[]), \
                mock.patch.object(rp, 'DRY', False), \
                mock.patch.object(rp, 'SPOT_CAD', 5600.0), \
                mock.patch.object(rp, 'RATE_CAD', rp.shiny_rates_cad(5600.0)), \
                mock.patch.object(rp, 'OUT_DIR', d), \
                mock.patch('builtins.print'):
            with self.assertRaises(SystemExit) as ctx:
                rp.main()
        self.assertIn('REFUSING --apply', str(ctx.exception.code))
        self.assertFalse(any('mutation' in q for q in calls))


if __name__ == '__main__':
    unittest.main()
