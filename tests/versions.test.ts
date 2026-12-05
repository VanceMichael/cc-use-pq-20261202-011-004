import assert from 'node:assert/strict';
import test from 'node:test';
import { base, book, desk, e1, e2, finance, harness, offer, p1, provider, referral, seed, slot } from './support.js';

const slotsWindow = '?from=2026-12-07T09:00:00Z&to=2026-12-11T00:00:00Z';
const janSlot = {
    id: 'slot-jan', providerId: p1.id, capacity: 1,
    start: '2027-01-05T10:00:00.000Z', end: '2027-01-05T11:00:00.000Z', capabilities: ['diagnostics'],
};
const spanSlot = {
    id: 'slot-span', providerId: p1.id, capacity: 1,
    start: '2026-12-31T23:00:00.000Z', end: '2027-01-01T01:00:00.000Z', capabilities: ['diagnostics'],
};

function longReferral(id = 'r1', enterpriseId = e1.id, district = 'north') {
    return { ...referral(id, enterpriseId), district, openFrom: base, openUntil: '2027-01-10T00:00:00.000Z' };
}

function corrected(id: string, districts: string[]) {
    return [{
        id, capability: 'diagnostics', districts,
        startsAt: '2026-01-01T00:00:00.000Z', endsAt: '2027-03-01T00:00:00.000Z', evidence: '换发后的资质档案',
    }];
}

test('提前登记下月版本后，候选与覆盖按服务日期分别呈现', async t => {
    const h = await harness(t);
    await h.ok('/providers', desk, provider(p1.id, 'north', ['north', 'east']));
    await h.ok('/slots', p1, slot('slot1', p1.id, 2));
    await h.ok('/slots', p1, janSlot);
    await h.ok('/referrals', e1, longReferral('r1', e1.id, 'north'));
    await h.ok('/referrals', e2, longReferral('r2', e2.id, 'east'));
    const registered = await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2027-01-01T00:00:00Z',
        accreditations: corrected('p1-acc-2', ['north']),
    });
    assert.deepEqual(registered.result.revoked, []);
    assert.deepEqual(registered.result.renewed, []);
    assert.deepEqual(registered.result.provider.versions.map((version: { revision: number; state: string }) =>
        [version.revision, version.state]), [[1, 'effective'], [2, 'scheduled']]);
    const northOptions = await h.get('/referrals/r1/candidates', e1);
    assert.deepEqual(northOptions.map((candidate: { slotId: string; accreditationId: string; directoryRevision: number }) =>
        [candidate.slotId, candidate.accreditationId, candidate.directoryRevision]),
        [['slot1', 'p1-acc', 1], ['slot-jan', 'p1-acc-2', 2]]);
    const eastOptions = await h.get('/referrals/r2/candidates', e2);
    assert.deepEqual(eastOptions.map((candidate: { slotId: string }) => candidate.slotId), ['slot1']);
    const before = await h.get('/providers/coverage?district=east&capability=diagnostics&from=2026-12-08T10:00:00Z&to=2026-12-08T11:00:00Z');
    assert.equal(before.length, 1);
    const after = await h.get('/providers/coverage?district=east&capability=diagnostics&from=2027-01-05T10:00:00Z&to=2027-01-05T11:00:00Z');
    assert.equal(after.length, 0);
    const jan = await h.get('/providers/coverage?district=north&capability=diagnostics&from=2027-01-05T10:00:00Z&to=2027-01-05T11:00:00Z');
    assert.equal(jan[0].accreditationId, 'p1-acc-2');
    assert.equal(jan[0].directoryRevision, 2);
});

test('跨版本时段只有整个服务窗口均有资格才能发出邀约', async t => {
    const h = await harness(t);
    await h.ok('/providers', desk, provider(p1.id, 'north', ['north', 'east']));
    await h.ok('/slots', p1, spanSlot);
    await h.ok('/funds', finance, { id: 'fund', district: 'north', year: 2026, budget: 50000, enterpriseLimit: 20000 });
    await h.ok('/referrals', e1, longReferral('r1', e1.id, 'north'));
    await h.ok('/referrals', e2, longReferral('r2', e2.id, 'east'));
    assert.equal((await h.get('/referrals/r2/candidates', e2)).length, 1);
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2027-01-01T00:00:00Z',
        accreditations: corrected('p1-acc-2', ['north']),
    });
    const options = await h.get('/referrals/r1/candidates', e1);
    assert.equal(options.length, 1);
    assert.deepEqual(options[0].segments.map((segment: { accreditationId: string; directoryRevision: number }) =>
        [segment.accreditationId, segment.directoryRevision]), [['p1-acc', 1], ['p1-acc-2', 2]]);
    const issued = await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot-span'));
    assert.equal(issued.result.eligibility.segments.length, 2);
    assert.equal(issued.result.eligibility.usableUntil, '2027-03-01T00:00:00.000Z');
    assert.deepEqual(await h.get('/referrals/r2/candidates', e2), []);
    await h.denied('/referrals/r2/offers', p1, offer('o2', 'slot-span'), 409, 'candidate_ineligible');
});

test('只换档案引用的订正保留原占位，新旧依据清晰并可按原承诺接受', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer());
    const renewed = await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2026-12-08T00:00:00Z',
        accreditations: corrected('p1-acc-v2', ['north']),
    });
    assert.deepEqual(renewed.result.revoked, []);
    assert.deepEqual(renewed.result.renewed, ['r1/o1']);
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.offers[0].status, 'held');
    assert.equal(view.offers[0].eligibility.accreditationId, 'p1-acc');
    assert.equal(view.offers[0].renewal.eligibility.accreditationId, 'p1-acc-v2');
    assert.equal((await h.get('/slots' + slotsWindow, p1))[0].remaining, 0);
    const accepted = await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    assert.equal(accepted.result.referral.status, 'booked');
    const booked = await h.get('/referrals/r1', e1);
    assert.equal(booked.offers[0].eligibility.accreditationId, 'p1-acc');
    assert.equal(booked.offers[0].renewal.eligibility.accreditationId, 'p1-acc-v2');
    await h.ok('/providers/p1/accreditation', desk, { revision: 2, accreditations: corrected('p1-acc-v3', ['south']) });
    const after = await h.get('/referrals/r1', e1);
    assert.equal(after.status, 'booked');
    assert.equal(after.offers[0].eligibility.accreditationId, 'p1-acc');
    assert.equal(after.funding.committed, 6000);
    h.setTime('2026-12-08T10:00:00.000Z');
    await h.ok('/referrals/r1/attend', p1, {});
    for (const [stage, evidence] of [['intake', 'a'], ['assessment', 'b'], ['handoff', 'c']] as const) {
        await h.ok('/referrals/r1/stages/' + stage + '/report', p1, { evidence, note: '交付凭证' });
        await h.ok('/referrals/r1/stages/' + stage + '/review', e1, { evidence, note: '企业核验', decision: 'accepted' });
    }
    await h.ok('/referrals/r1/invoices', p1, { id: 'inv', amount: 6000, evidence: ['a', 'b', 'c'] });
    await h.ok('/referrals/r1/invoices/inv/review', finance, { decision: 'approved', note: '按承诺核销', receipt: 'rcpt-renew' });
    const payment = await h.get('/payments/rcpt-renew', finance);
    assert.equal(payment.accreditation.accreditationId, 'p1-acc-v2');
});

test('再次订正与撤回后，待签邀约的依据跟随最终有效版本', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer());
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1, effectiveAt: '2026-12-08T00:00:00Z', accreditations: corrected('p1-acc-v2', ['north']),
    });
    const again = await h.ok('/providers/p1/accreditation', desk, {
        revision: 2, effectiveAt: '2026-12-08T06:00:00Z', accreditations: corrected('p1-acc-v3', ['north']),
    });
    assert.deepEqual(again.result.renewed, ['r1/o1']);
    let view = await h.get('/referrals/r1', e1);
    assert.equal(view.offers[0].renewal.eligibility.accreditationId, 'p1-acc-v3');
    const back = await h.ok('/providers/p1/accreditation/3/withdraw', desk, { revision: 3, reason: '再次订正有误' });
    assert.deepEqual(back.result.renewed, ['r1/o1']);
    view = await h.get('/referrals/r1', e1);
    assert.equal(view.offers[0].renewal.eligibility.accreditationId, 'p1-acc-v2');
    const reverted = await h.ok('/providers/p1/accreditation/2/withdraw', desk, { revision: 4, reason: '订正撤销' });
    assert.deepEqual(reverted.result.renewed, ['r1/o1']);
    view = await h.get('/referrals/r1', e1);
    assert.equal(view.offers[0].renewal, undefined);
    assert.equal(view.offers[0].eligibility.accreditationId, 'p1-acc');
    const accepted = await h.ok('/referrals/r1/offers/o1/accept', e1, {});
    assert.equal(accepted.result.referral.status, 'booked');
});

test('缩小范围的订正停止旧邀约接受并还名额，撤回新版本不静默恢复承诺', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer());
    const changed = await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2026-12-08T00:00:00Z',
        accreditations: corrected('p1-acc-v2', ['south']),
    });
    assert.deepEqual(changed.result.revoked, ['r1/o1']);
    assert.equal((await h.get('/slots' + slotsWindow))[0].remaining, 1);
    await h.denied('/referrals/r1/offers/o1/accept', e1, {}, 409, 'offer_evidence_changed');
    const withdrawn = await h.ok('/providers/p1/accreditation/2/withdraw', desk, { revision: 2, reason: '订正内容有误' });
    assert.equal(withdrawn.result.provider.versions[1].state, 'withdrawn');
    assert.equal(withdrawn.result.provider.versions[1].withdrawReason, '订正内容有误');
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.offers[0].status, 'withdrawn');
    assert.equal(view.offers[0].reason, '机构服务资质变更');
    const options = await h.get('/referrals/r1/candidates', e1);
    assert.deepEqual(options.map((candidate: { slotId: string; accreditationId: string }) =>
        [candidate.slotId, candidate.accreditationId]), [['slot1', 'p1-acc']]);
    await h.ok('/referrals/r1/offers', p1, offer('o2'));
    const issued = await h.get('/referrals/r1', e1);
    assert.equal(issued.offers[1].eligibility.accreditationId, 'p1-acc');
    assert.equal(issued.offers[1].eligibility.directoryRevision, 1);
    await h.denied('/providers/p1/accreditation/1/withdraw', desk, { revision: 3, reason: '历史版本' }, 409, 'version_already_effective');
    await h.denied('/providers/p1/accreditation/1/correct', desk, { revision: 3, accreditations: corrected('p1-acc', ['north']) }, 409, 'version_already_effective');
    await h.denied('/providers/p1/accreditation/2/withdraw', desk, { revision: 3, reason: '重复撤回' }, 409, 'version_withdrawn');
});

test('修正尚未生效的版本后按最终内容重新评估，已撤回邀约不恢复', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/slots', p1, janSlot);
    await h.ok('/funds', finance, { id: 'fund27', district: 'north', year: 2027, budget: 50000, enterpriseLimit: 20000 });
    await h.ok('/referrals', e1, longReferral());
    await h.ok('/referrals/r1/offers', p1, offer('o1', 'slot-jan'));
    const registered = await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2027-01-01T00:00:00Z',
        accreditations: corrected('p1-acc-2', ['east']),
    });
    assert.deepEqual(registered.result.revoked, ['r1/o1']);
    const correctedResult = await h.ok('/providers/p1/accreditation/2/correct', desk, {
        revision: 2,
        accreditations: corrected('p1-acc-2', ['north']),
    });
    assert.deepEqual(correctedResult.result.revoked, []);
    assert.equal((await h.get('/referrals/r1', e1)).offers[0].status, 'withdrawn');
    const options = await h.get('/referrals/r1/candidates', e1);
    assert.deepEqual(options.map((candidate: { slotId: string; accreditationId: string }) =>
        [candidate.slotId, candidate.accreditationId]), [['slot1', 'p1-acc'], ['slot-jan', 'p1-acc-2']]);
    const moved = await h.ok('/providers/p1/accreditation/2/correct', desk, { revision: 3, effectiveAt: '2026-12-20T00:00:00Z' });
    assert.equal(moved.result.provider.versions[1].effectiveAt, '2026-12-20T00:00:00.000Z');
    await h.denied('/providers/p1/accreditation', desk, {
        revision: 4, effectiveAt: '2026-12-20T00:00:00Z', accreditations: corrected('p1-acc-3', ['north']),
    }, 409, 'version_effective_clash');
    await h.denied('/providers/p1/accreditation/2/correct', desk, { revision: 4 }, 422, 'version_patch_empty');
    await h.denied('/providers/p1/accreditation/2/correct', desk, { revision: 1, accreditations: corrected('p1-acc-2', ['north']) }, 409, 'stale_directory_revision');
    await h.denied('/providers/p1/accreditation', desk, {
        revision: 4, effectiveAt: '2026-12-06T00:00:00Z', accreditations: corrected('p1-acc-3', ['north']),
    }, 422, 'version_effective_past');
});

test('已确认预约保留当时依据，实际日期不再合格时列入待重新确认', async t => {
    const h = await harness(t);
    await seed(h, { capacity: 2 });
    await h.ok('/slots', p1, janSlot);
    await h.ok('/funds', finance, { id: 'fund27', district: 'north', year: 2027, budget: 50000, enterpriseLimit: 20000 });
    await book(h);
    await h.ok('/referrals', e2, longReferral('r2', e2.id));
    await h.ok('/referrals/r2/offers', p1, offer('o1', 'slot-jan'));
    await h.ok('/referrals/r2/offers/o1/accept', e2, {});
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2027-01-01T00:00:00Z',
        accreditations: corrected('p1-acc-2', ['south']),
    });
    for (const id of ['r1', 'r2']) {
        const view = await h.get('/referrals/' + id);
        assert.equal(view.status, 'booked');
        const signed = view.offers.find((entry: { id: string }) => entry.id === view.acceptedOffer);
        assert.equal(signed.eligibility.accreditationId, 'p1-acc');
        assert.equal(signed.eligibility.directoryRevision, 1);
    }
    const list = await h.get('/operations/reconfirmations');
    assert.equal(list.records.length, 1);
    const item = list.records[0];
    assert.equal(item.id, 'r2');
    assert.equal(item.disposition, 'release');
    assert.equal(item.agreed.accreditationId, 'p1-acc');
    assert.equal(item.current, null);
    assert.equal(item.fulfillableUntil, '2027-01-01T00:00:00.000Z');
    assert.equal(item.releaseBy, '2027-01-05T10:00:00.000Z');
    await h.ok('/referrals/r2/terminate', desk, { reason: '服务日期不再满足资质范围' });
    assert.equal((await h.get('/operations/reconfirmations')).records.length, 0);
    assert.equal((await h.get('/slots?from=2027-01-01T00:00:00Z&to=2027-01-10T00:00:00Z'))[0].remaining, 1);
});

test('确认后仅换档案引用的预约仍可履行并列明新旧依据', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2026-12-08T00:00:00Z',
        accreditations: corrected('p1-acc-v2', ['north']),
    });
    const list = await h.get('/operations/reconfirmations');
    assert.equal(list.records.length, 1);
    const item = list.records[0];
    assert.equal(item.id, 'r1');
    assert.equal(item.disposition, 'fulfillable');
    assert.equal(item.agreed.accreditationId, 'p1-acc');
    assert.equal(item.current.accreditationId, 'p1-acc-v2');
    assert.equal(item.fulfillableUntil, '2027-03-01T00:00:00.000Z');
    assert.equal(item.releaseBy, undefined);
    const view = await h.get('/referrals/r1', e1);
    assert.equal(view.status, 'booked');
    assert.equal(view.appointment.state, 'confirmed');
});

test('未来版本发布与企业接受同时到达时不签下过时承诺', async t => {
    const h = await harness(t);
    await seed(h);
    await h.ok('/referrals', e1, referral());
    await h.ok('/referrals/r1/offers', p1, offer());
    const breaking = { revision: 1, effectiveAt: '2026-12-08T00:00:00Z', accreditations: corrected('p1-acc-2', ['south']) };
    const [publication, acceptance] = await Promise.all([
        h.post('/providers/p1/accreditation', desk, breaking),
        h.post('/referrals/r1/offers/o1/accept', e1, {}),
    ]);
    if (acceptance.status === 200) {
        assert.equal(publication.status, 200);
        const list = await h.get('/operations/reconfirmations');
        assert.deepEqual(list.records.map((record: { id: string }) => record.id), ['r1']);
    } else {
        assert.equal(publication.status, 200);
        assert.equal(acceptance.status, 409);
        assert.equal(acceptance.data.error, 'offer_evidence_changed');
        const view = await h.get('/referrals/r1', e1);
        assert.equal(view.status, 'looking');
        assert.equal(view.offers[0].status, 'withdrawn');
    }
});

test('版本订正不改写历史办理回读与过去覆盖查询的解释', async t => {
    const h = await harness(t);
    await seed(h);
    await book(h);
    const start = '2026-12-08T10:00:00.000Z';
    h.setTime(start);
    await h.ok('/referrals/r1/attend', p1, {});
    for (const [stage, evidence] of [['intake', 'a'], ['assessment', 'b'], ['handoff', 'c']] as const) {
        await h.ok('/referrals/r1/stages/' + stage + '/report', p1, { evidence, note: '交付凭证' });
        await h.ok('/referrals/r1/stages/' + stage + '/review', e1, { evidence, note: '企业核验', decision: 'accepted' });
    }
    await h.ok('/providers/p1/accreditation', desk, {
        revision: 1,
        effectiveAt: '2026-12-09T00:00:00Z',
        accreditations: corrected('p1-acc-2', ['south']),
    });
    await h.ok('/referrals/r1/invoices', p1, { id: 'inv', amount: 6000, evidence: ['a', 'b', 'c'] });
    await h.ok('/referrals/r1/invoices/inv/review', finance, { decision: 'approved', note: '按承诺核销', receipt: 'rcpt' });
    const payment = await h.get('/payments/rcpt', finance);
    assert.equal(payment.accreditation.accreditationId, 'p1-acc');
    assert.equal(payment.accreditation.directoryRevision, 1);
    const past = await h.get('/providers/coverage?district=north&capability=diagnostics&from=2026-12-08T10:00:00Z&to=2026-12-08T11:00:00Z');
    assert.deepEqual(past.map((entry: { id: string }) => entry.id), ['p1']);
    assert.equal(past[0].accreditationId, 'p1-acc');
    const later = await h.get('/providers/coverage?district=north&capability=diagnostics&from=2026-12-09T10:00:00Z&to=2026-12-09T11:00:00Z');
    assert.equal(later.length, 0);
});
