import { addMinutes, cap, conflict, keyFor, missing, type Instant } from '../rules.js';

export const capabilities = ['diagnostics', 'accounting', 'digitization', 'training', 'legal'] as const;
export type Capability = typeof capabilities[number];

export interface Accreditation {
    id: string;
    capability: Capability;
    districts: string[];
    startsAt: Instant;
    endsAt: Instant;
    evidence: string;
}

export interface AccreditationVersion {
    revision: number;
    effectiveAt: Instant;
    recordedAt: Instant;
    accreditations: Accreditation[];
    withdrawnAt?: Instant;
    withdrawReason?: string;
}

export interface ProviderInput {
    id: string;
    label: string;
    district: string;
    accreditations: Accreditation[];
}

export interface Provider {
    id: string;
    label: string;
    district: string;
    versions: AccreditationVersion[];
    status: 'active' | 'suspended';
    revision: number;
    revisedAt: Instant;
    suspensionReason?: string;
}

export interface CoverageSegment {
    from: Instant;
    to: Instant;
    accreditationId: string;
    directoryRevision: number;
    usableUntil: Instant;
}

export interface Eligibility {
    accreditationId: string;
    directoryRevision: number;
    local: boolean;
    usableUntil: Instant;
    segments: CoverageSegment[];
}

export interface CoverageQuery {
    district: string;
    capability: Capability;
    from: Instant;
    to: Instant;
}

export function register(directory: Record<string, Provider>, input: ProviderInput, now: Instant): Provider {
    if (directory[input.id]) {
        conflict('provider_exists', '该机构编号已登记');
    }
    validateAccreditations(input.accreditations);
    const provider: Provider = {
        id: input.id,
        label: input.label,
        district: input.district,
        versions: [{
            revision: 1,
            effectiveAt: input.accreditations.map(item => item.startsAt).reduce((earliest, item) => item < earliest ? item : earliest),
            recordedAt: now,
            accreditations: input.accreditations,
        }],
        status: 'active',
        revision: 1,
        revisedAt: now,
    };
    directory[provider.id] = provider;
    return provider;
}

export function byProvider(directory: Record<string, Provider>, id: string): Provider {
    return directory[id] ?? missing('provider_missing', '没有查到该服务机构');
}

function timeline(provider: Provider): AccreditationVersion[] {
    return provider.versions
        .filter(version => !version.withdrawnAt)
        .sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt) || a.revision - b.revision);
}

export function versionAt(provider: Provider, at: Instant): AccreditationVersion | undefined {
    return timeline(provider).filter(version => version.effectiveAt <= at).at(-1);
}

export function reseal(
    provider: Provider,
    certificates: Accreditation[],
    revision: number,
    now: Instant,
    effectiveAt: Instant = now,
): Provider {
    requireRevision(provider, revision);
    validateAccreditations(certificates);
    if (effectiveAt < now) {
        cap('version_effective_past', '资质版本生效时间不可早于当前时间');
    }
    if (effectiveAt > now && provider.versions.some(version => !version.withdrawnAt && version.effectiveAt === effectiveAt)) {
        conflict('version_effective_clash', '同一生效时间已登记其他资质版本');
    }
    provider.revision += 1;
    provider.revisedAt = now;
    provider.versions.push({
        revision: provider.revision,
        effectiveAt,
        recordedAt: now,
        accreditations: certificates,
    });
    return provider;
}

function scheduledVersion(provider: Provider, versionRevision: number, now: Instant): AccreditationVersion {
    const version = provider.versions.find(item => item.revision === versionRevision)
        ?? missing('version_missing', '没有查到该资质版本');
    if (version.withdrawnAt) {
        conflict('version_withdrawn', '该资质版本已撤回');
    }
    if (version.effectiveAt <= now) {
        conflict('version_already_effective', '已生效的资质版本只能登记新的订正版本');
    }
    return version;
}

export function correctVersion(
    provider: Provider,
    versionRevision: number,
    revision: number,
    patch: { accreditations?: Accreditation[]; effectiveAt?: Instant },
    now: Instant,
): Provider {
    requireRevision(provider, revision);
    const version = scheduledVersion(provider, versionRevision, now);
    if (patch.accreditations) {
        validateAccreditations(patch.accreditations);
    }
    const effectiveAt = patch.effectiveAt ?? version.effectiveAt;
    if (effectiveAt < now) {
        cap('version_effective_past', '资质版本生效时间不可早于当前时间');
    }
    if (provider.versions.some(item => item.revision !== version.revision && !item.withdrawnAt && item.effectiveAt === effectiveAt)) {
        conflict('version_effective_clash', '同一生效时间已登记其他资质版本');
    }
    if (patch.accreditations) {
        version.accreditations = patch.accreditations;
    }
    version.effectiveAt = effectiveAt;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

export function withdrawVersion(provider: Provider, versionRevision: number, revision: number, reason: string, now: Instant): Provider {
    requireRevision(provider, revision);
    const version = scheduledVersion(provider, versionRevision, now);
    version.withdrawnAt = now;
    version.withdrawReason = reason;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

export function suspend(provider: Provider, revision: number, reason: string, now: Instant): Provider {
    requireRevision(provider, revision);
    if (provider.status === 'suspended') {
        conflict('already_suspended', '机构已经暂停接收服务');
    }
    provider.status = 'suspended';
    provider.suspensionReason = reason;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

export function resume(provider: Provider, revision: number, now: Instant): Provider {
    requireRevision(provider, revision);
    if (provider.status === 'active') {
        conflict('already_active', '机构已经开放服务');
    }
    if (!provider.versions.some(version => !version.withdrawnAt && version.accreditations.some(certificate => certificate.endsAt > now))) {
        conflict('no_current_or_future_scope', '恢复接单前需要登记尚未过期的资质');
    }
    provider.status = 'active';
    delete provider.suspensionReason;
    provider.revision += 1;
    provider.revisedAt = now;
    return provider;
}

function requireRevision(provider: Provider, revision: number): void {
    if (provider.revision !== revision) {
        conflict('stale_directory_revision', '机构资料已更新，请重新确认当前版本');
    }
}

function validateAccreditations(certificates: Accreditation[]): void {
    const ids = new Set<string>();
    for (const item of certificates) {
        if (item.startsAt >= item.endsAt) {
            cap('certificate_window', '资质的有效期结束须晚于起始');
        }
        if (ids.has(item.id)) {
            cap('certificate_duplicate', '同一机构下的资质证号不可重复');
        }
        if (!item.districts.length || new Set(item.districts).size !== item.districts.length) {
            cap('certificate_districts', '资质服务地区必须明确且不可重复');
        }
        ids.add(item.id);
    }
}

function coverageChain(
    provider: Provider,
    capability: Capability,
    district: string | undefined,
    from: Instant,
    to: Instant,
): CoverageSegment[] | undefined {
    const boundaries = [...new Set(timeline(provider)
        .map(version => version.effectiveAt)
        .filter(at => from < at && at < to))];
    const points = [from, ...boundaries, to];
    const chain: CoverageSegment[] = [];
    for (let index = 0; index + 1 < points.length; index += 1) {
        const segFrom = points[index];
        const segTo = points[index + 1];
        const version = versionAt(provider, segFrom);
        if (!version) {
            return undefined;
        }
        const certificate = version.accreditations
            .filter(item => item.capability === capability
                && (!district || item.districts.includes(district))
                && item.startsAt <= segFrom && segTo <= item.endsAt)
            .sort((left, right) => right.endsAt.localeCompare(left.endsAt) || left.id.localeCompare(right.id))[0];
        if (!certificate) {
            return undefined;
        }
        const last = chain.at(-1);
        if (last && last.accreditationId === certificate.id && last.directoryRevision === version.revision) {
            last.to = segTo;
        } else {
            chain.push({
                from: segFrom,
                to: segTo,
                accreditationId: certificate.id,
                directoryRevision: version.revision,
                usableUntil: certificate.endsAt,
            });
        }
    }
    return chain;
}

export function evidenceFor(
    provider: Provider,
    query: CoverageQuery,
): Eligibility | undefined {
    if (provider.status !== 'active') {
        return undefined;
    }
    const chain = coverageChain(provider, query.capability, query.district, query.from, query.to);
    if (!chain) {
        return undefined;
    }
    return {
        accreditationId: chain[0].accreditationId,
        directoryRevision: chain[0].directoryRevision,
        local: provider.district === query.district,
        usableUntil: chain.map(segment => segment.usableUntil).reduce((earliest, item) => item < earliest ? item : earliest),
        segments: chain,
    };
}

export function capabilityCovered(provider: Provider, capability: Capability, from: Instant, to: Instant): boolean {
    return coverageChain(provider, capability, undefined, from, to) !== undefined;
}

export function sameBasis(first: Eligibility, second: Eligibility): boolean {
    return first.segments.length === second.segments.length
        && first.segments.every((segment, index) => segment.accreditationId === second.segments[index].accreditationId);
}

export function promisedHorizon(provider: Provider, query: CoverageQuery, agreed: Eligibility): Instant {
    let horizon = agreed.usableUntil;
    for (const segment of agreed.segments) {
        const version = provider.versions.find(item => item.revision === segment.directoryRevision);
        if (version?.withdrawnAt && version.effectiveAt < horizon) {
            horizon = version.effectiveAt;
        }
    }
    const versions = timeline(provider);
    for (const [index, version] of versions.entries()) {
        const reignStart = version.effectiveAt > query.from ? version.effectiveAt : query.from;
        const next = versions[index + 1];
        const reignEnd = next && next.effectiveAt < query.to ? next.effectiveAt : query.to;
        if (reignStart >= reignEnd) {
            continue;
        }
        const honored = agreed.segments.every(segment => {
            const from = segment.from > reignStart ? segment.from : reignStart;
            const to = segment.to < reignEnd ? segment.to : reignEnd;
            if (from >= to) {
                return true;
            }
            return version.accreditations.some(item => item.id === segment.accreditationId
                && item.capability === query.capability
                && item.districts.includes(query.district)
                && item.startsAt <= from && to <= item.endsAt);
        });
        if (!honored) {
            if (version.effectiveAt < horizon) {
                horizon = version.effectiveAt;
            }
            break;
        }
    }
    return horizon;
}

export function coverage(directory: Record<string, Provider>, query: CoverageQuery) {
    if (query.from >= query.to) {
        cap('coverage_window', '查询结束须晚于起始');
    }
    return Object.values(directory)
        .flatMap(provider => {
            const evidence = evidenceFor(provider, query);
            return evidence ? [{ id: provider.id, label: provider.label, district: provider.district, ...evidence }] : [];
        })
        .sort((a, b) => Number(b.local) - Number(a.local) || a.id.localeCompare(b.id));
}

export function providerView(provider: Provider, now: Instant) {
    const current = versionAt(provider, now);
    return {
        ...provider,
        accreditations: current?.accreditations ?? [],
        versions: provider.versions.map(version => ({
            ...version,
            state: version.withdrawnAt ? 'withdrawn'
                : version.effectiveAt > now ? 'scheduled'
                : version.revision === current?.revision ? 'effective' : 'superseded',
        })),
    };
}

export interface ScopeSummary {
    providerId: string;
    providerLabel: string;
    serviceKey: string;
    capability: Capability;
    district: string;
    active: boolean;
    expiresSoon: boolean;
}

export function summarize(directory: Record<string, Provider>, epoch: Instant, days: number): ScopeSummary[] {
    const horizon = addMinutes(epoch, days * 1440);
    const records = new Map<string, ScopeSummary>();
    for (const provider of Object.values(directory)) {
        const current = versionAt(provider, epoch);
        for (const version of provider.versions) {
            if (version.withdrawnAt) {
                continue;
            }
            for (const certificate of version.accreditations) {
                for (const district of certificate.districts) {
                    const serviceKey = keyFor(provider.id, district, certificate.capability);
                    const active = provider.status === 'active' && version === current
                        && certificate.startsAt <= epoch && epoch < certificate.endsAt;
                    if (certificate.endsAt <= epoch) {
                        continue;
                    }
                    const expiresSoon = active && certificate.endsAt <= horizon;
                    const prior = records.get(serviceKey);
                    if (prior?.active && !active) {
                        continue;
                    }
                    records.set(serviceKey, {
                        providerId: provider.id,
                        providerLabel: provider.label,
                        serviceKey,
                        capability: certificate.capability,
                        district,
                        active,
                        expiresSoon: prior?.active ? prior.expiresSoon && expiresSoon : expiresSoon,
                    });
                }
            }
        }
    }
    return [...records.values()].sort((a, b) => a.serviceKey.localeCompare(b.serviceKey));
}
