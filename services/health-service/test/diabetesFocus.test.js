import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasDiabetesFocus } from '../utils/diabetesFocus.js';

test('a glucose goal plan still counts', () => {
  assert.equal(hasDiabetesFocus({ goalPlan: { draft: { type: 'glucose' } } }), true);
});

test('a stated diabetes or prediabetes condition counts without a plan', () => {
  assert.equal(hasDiabetesFocus({ guidance: { hasCondition: true, conditionType: 'diabetes' } }), true);
  assert.equal(hasDiabetesFocus({ guidance: { hasCondition: true, conditionType: 'prediabetes' } }), true);
});

test('"no condition" or an unrelated answer does not', () => {
  assert.equal(hasDiabetesFocus({ guidance: { hasCondition: false, conditionType: null } }), false);
  assert.equal(hasDiabetesFocus({ guidance: { hasCondition: true, conditionType: null } }), false);
  assert.equal(hasDiabetesFocus({ guidance: { hasCondition: null, conditionType: 'diabetes' } }), false);
  assert.equal(hasDiabetesFocus({}), false);
  assert.equal(hasDiabetesFocus(), false);
});
