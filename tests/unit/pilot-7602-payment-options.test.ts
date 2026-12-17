import { describe, expect, it } from 'vitest';
import { normalizePaymentOptions } from '../../scripts/piloto-7602/normalize-payment-options';
import { readStudyxPaymentOptions } from '../../src/features/orchestration/domain/business-context';

const link = (s: string) => `https://buy.stripe.com/test_${s}0000000000`;
const numeric = () => [
  { code: 'monthly_12', currency: 'USD', installments: 12, installment_amount: 30, total_amount: 360, payment_link: link('a') },
  { code: 'monthly_6', currency: 'USD', installments: 6, installment_amount: 60, total_amount: 360, payment_link: link('b') },
  { code: 'one_time', currency: 'USD', installments: 1, installment_amount: 360, total_amount: 360, payment_link: link('c') },
];
const resolver = { PAYMENT_LINK_SANDBOX_12M: link('a'), PAYMENT_LINK_SANDBOX_6M: link('b'), PAYMENT_LINK_SANDBOX_CONTADO: link('c') };

describe('piloto 7602 · payment_options', () => {
  it('numeric amounts are rejected by the shared reader (the incident)', () => {
    expect(readStudyxPaymentOptions({ payment_options: numeric() })).toEqual([]);
  });

  it('normalizes only the money fields and the reader then returns the three plans', () => {
    const next = normalizePaymentOptions(numeric(), resolver);
    expect(next.map((o) => [o.code, o.installment_amount, o.total_amount, o.installments, o.payment_link])).toEqual([
      ['monthly_12', '30.00', '360.00', 12, link('a')],
      ['monthly_6', '60.00', '360.00', 6, link('b')],
      ['one_time', '360.00', '360.00', 1, link('c')],
    ]);
    expect(readStudyxPaymentOptions({ payment_options: next }).map((o) => o.code)).toEqual(['monthly_12', 'monthly_6', 'one_time']);
  });

  it('is idempotent on values that already honour the contract', () => {
    const once = normalizePaymentOptions(numeric());
    expect(normalizePaymentOptions(once)).toEqual(once);
  });

  it('never rounds or invents: a 359 total, wrong installments or a non-test link abort', () => {
    const total = numeric(); total[2].total_amount = 359;
    expect(() => normalizePaymentOptions(total)).toThrow('PAYMENT_OPTION_TOTAL:one_time');
    const cuotas = numeric(); cuotas[0].installments = 10;
    expect(() => normalizePaymentOptions(cuotas)).toThrow('PAYMENT_OPTION_INSTALLMENTS:monthly_12');
    const live = numeric(); live[1].payment_link = 'https://buy.stripe.com/live0000';
    expect(() => normalizePaymentOptions(live)).toThrow('PAYMENT_OPTION_LINK:monthly_6');
    const dup = numeric(); dup[1].payment_link = link('a');
    expect(() => normalizePaymentOptions(dup)).toThrow('PAYMENT_OPTION_LINK:monthly_6');
    const fx = numeric(); fx[0].installment_amount = 30.004;
    expect(() => normalizePaymentOptions(fx)).toThrow('PAYMENT_OPTION_INSTALLMENT_AMOUNT:monthly_12');
  });

  it('aborts when a plan link does not match the resolver link for the same code', () => {
    expect(() => normalizePaymentOptions(numeric(), { ...resolver, PAYMENT_LINK_SANDBOX_6M: link('z') }))
      .toThrow('PAYMENT_OPTION_LINK_RESOLVER_MISMATCH:monthly_6');
  });
});
