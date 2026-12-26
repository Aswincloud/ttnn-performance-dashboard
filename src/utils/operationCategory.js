// Which table category an operation belongs to. Pure and dependency-free apart
// from the catalog, so it is unit-tested under `node --test`.
import { operationsCatalog } from './operationsCatalog.js';

// Catalog path → the category name shown in the table and the filter.
const BINARY_SUBCATEGORY = {
  arithmetic: 'Binary Arithmetic',
  arithmetic_inplace: 'Binary Inplace',
  comparison: 'Binary Comparison',
  comparison_inplace: 'Binary Inplace',
  logical: 'Binary Logical',
  logical_inplace: 'Binary Inplace',
  bitwise: 'Binary Logical',
  mathematical: 'Binary Arithmetic',
  mathematical_inplace: 'Binary Inplace',
  advanced: 'Binary Arithmetic',
};
const BACKWARD_SUBCATEGORY = {
  unary_backward: 'Unary Backward',
  binary_backward: 'Binary Backward',
  ternary_backward: 'Ternary Backward',
  reduction_backward: 'Reduction Backward',
};

// Built once: operation name → category. Later entries never overwrite earlier
// ones, so the order below is the precedence (most specific first).
function buildIndex() {
  const index = new Map();
  const put = (operations, category) => {
    for (const op of operations || []) if (!index.has(op)) index.set(op, category);
  };
  const c = operationsCatalog.categories;
  for (const [key, sub] of Object.entries(c.backward.subcategories)) {
    put(sub.operations, BACKWARD_SUBCATEGORY[key] || 'Unary Backward');
  }
  for (const sub of Object.values(c.complex.subcategories)) put(sub.operations, 'Complex');
  put(c.reduction.operations, 'Reduction');
  put(c.ternary.operations, 'Ternary');
  for (const [key, sub] of Object.entries(c.binary.subcategories)) {
    put(sub.operations, BINARY_SUBCATEGORY[key] || 'Binary Arithmetic');
  }
  for (const [key, sub] of Object.entries(c.unary.subcategories)) {
    put(sub.operations, key === 'unary_inplace' ? 'Unary Inplace' : 'Unary');
  }
  return index;
}

const INDEX = buildIndex();

// True when the catalog lists the operation (case-insensitive).
export function isCatalogued(operationName) {
  return INDEX.has(String(operationName).toLowerCase());
}

// Category for an operation name. An operation the catalog does not know yet
// (tt-metal adds ops faster than the catalog is updated) is placed by its
// naming convention instead of being filed under plain "Unary": `*_bw` is a
// backward op and a trailing underscore is an in-place op, and both of those
// categories are hidden by default.
export function getOperationCategory(operationName) {
  const name = String(operationName).toLowerCase();
  const known = INDEX.get(name);
  if (known) return known;
  if (name.endsWith('_bw')) return 'Unary Backward';
  if (name.endsWith('_')) return 'Unary Inplace';
  return 'Unary';
}
