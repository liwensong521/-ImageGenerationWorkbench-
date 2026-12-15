'use strict';

function nextSequenceNumber(values = []) {
  const used = new Set(values.filter(value => Number.isSafeInteger(value) && value > 0));
  let next = 1;
  while (used.has(next)) next++;
  return next;
}

module.exports = { nextSequenceNumber };
