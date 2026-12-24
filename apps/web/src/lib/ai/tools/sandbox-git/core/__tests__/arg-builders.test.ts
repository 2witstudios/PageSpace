import { describe, test } from 'vitest';
import { assert } from '@/test/riteway';
import {
  optArg,
  optFlag,
  csvFlag,
} from '../arg-builders';

// Argv-construction primitives that replace the 120+ ad-hoc conditional spreads
// and 9 `list.join(',')` copies.

describe('optArg', () => {
  test('present value emits flag + value', () => {
    assert({ given: 'a present value', should: 'emit [flag, value]', actual: optArg('--base', 'main'), expected: ['--base', 'main'] });
  });
  test('undefined value emits nothing', () => {
    assert({ given: 'an undefined value', should: 'emit []', actual: optArg('--base', undefined), expected: [] });
  });
  test('empty-string value emits nothing (truthiness match)', () => {
    assert({ given: 'an empty-string value', should: 'emit [] — preserves the `x ? [flag,x] : []` idiom', actual: optArg('--base', ''), expected: [] });
  });
});

describe('optFlag', () => {
  test('true condition emits the flag', () => {
    assert({ given: 'a true condition', should: 'emit [flag]', actual: optFlag('--cached', true), expected: ['--cached'] });
  });
  test('false condition emits nothing', () => {
    assert({ given: 'a false condition', should: 'emit []', actual: optFlag('--cached', false), expected: [] });
  });
  test('undefined condition emits nothing', () => {
    assert({ given: 'an undefined condition', should: 'emit []', actual: optFlag('--cached', undefined), expected: [] });
  });
});

describe('csvFlag', () => {
  test('non-empty list joins with comma', () => {
    assert({ given: 'a non-empty list', should: 'emit [flag, "a,b"]', actual: csvFlag('--label', ['a', 'b']), expected: ['--label', 'a,b'] });
  });
  test('single-element list', () => {
    assert({ given: 'a single-element list', should: 'emit [flag, "a"]', actual: csvFlag('--label', ['a']), expected: ['--label', 'a'] });
  });
  test('empty list emits nothing', () => {
    assert({ given: 'an empty list', should: 'emit []', actual: csvFlag('--label', []), expected: [] });
  });
  test('undefined list emits nothing', () => {
    assert({ given: 'an undefined list', should: 'emit []', actual: csvFlag('--label', undefined), expected: [] });
  });
});
