// The operations catalog drives the table's category badges and filter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationsCatalog } from '../src/utils/operationsCatalog.js';
import { getOperationCategory, isCatalogued } from '../src/utils/operationCategory.js';

// Every leaf list of operations in the catalog, with its declared count.
function leaves() {
  const out = [];
  for (const [name, category] of Object.entries(operationsCatalog.categories)) {
    if (category.subcategories) {
      let total = 0;
      for (const [sub, node] of Object.entries(category.subcategories)) {
        out.push({ path: `${name}/${sub}`, operations: node.operations, count: node.count });
        total += node.operations.length;
      }
      out.push({ path: `${name} (total)`, operations: { length: total }, count: category.total_count });
    } else {
      out.push({ path: name, operations: category.operations, count: category.total_count });
    }
  }
  return out;
}

test('catalog counts match the lists they describe', () => {
  for (const leaf of leaves()) {
    assert.equal(leaf.operations.length, leaf.count, `count of ${leaf.path}`);
  }
  const total = Object.values(operationsCatalog.categories).reduce((n, c) => n + c.total_count, 0);
  assert.equal(operationsCatalog.metadata.total_operations, total);
  const p = operationsCatalog.priority_classification;
  assert.equal(p.high_priority.operations.length, p.high_priority.count);
  assert.equal(p.high_priority.count + p.medium_priority.count + p.low_priority.count, total);
});

test('no operation is listed in two places', () => {
  const seen = new Map();
  for (const leaf of leaves()) {
    if (!Array.isArray(leaf.operations)) continue;
    for (const op of leaf.operations) {
      assert.ok(!seen.has(op), `${op} is in both ${seen.get(op)} and ${leaf.path}`);
      seen.set(op, leaf.path);
    }
  }
});

test('operations that used to fall through to "Unary" are categorised', () => {
  const expected = {
    div: 'Binary Arithmetic',
    floor_div: 'Binary Arithmetic',
    rsub: 'Binary Arithmetic',
    gcd: 'Binary Arithmetic',
    xlogy: 'Binary Arithmetic',
    bitwise_left_shift: 'Binary Logical',
    logical_right_shift: 'Binary Logical',
    snake_beta: 'Ternary',
    celu: 'Unary',
    normalize_hw: 'Unary',
    threshold_bw: 'Unary Backward',
    rdiv_bw: 'Unary Backward',
    concat_bw: 'Binary Backward',
    prod_bw: 'Reduction Backward',
    // unchanged behaviour
    add: 'Binary Arithmetic',
    add_: 'Binary Inplace',
    where: 'Ternary',
    sum: 'Reduction',
    polar: 'Complex',
    logical_not_: 'Unary Inplace',
    ADD: 'Binary Arithmetic',
  };
  for (const [op, category] of Object.entries(expected)) {
    assert.equal(getOperationCategory(op), category, op);
  }
});

test('an operation the catalog does not know is placed by its naming convention', () => {
  assert.equal(isCatalogued('brand_new_op'), false);
  assert.equal(getOperationCategory('brand_new_op'), 'Unary');
  assert.equal(getOperationCategory('brand_new_op_bw'), 'Unary Backward');
  assert.equal(getOperationCategory('brand_new_op_'), 'Unary Inplace');
});
