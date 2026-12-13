const LEASE_IDENTITY_FIELDS = Object.freeze([
  'requestId',
  'leaseId',
  'ownerServerInstanceId',
  'responseEpoch',
]);

function hasLeaseIdentity(value) {
  return Boolean(value && typeof value === 'object'
    && typeof value.requestId === 'string' && value.requestId.trim()
    && typeof value.leaseId === 'string' && value.leaseId.trim()
    && typeof value.ownerServerInstanceId === 'string' && value.ownerServerInstanceId.trim()
    && Number.isSafeInteger(value.responseEpoch) && value.responseEpoch >= 0);
}

export function sameLeaseIdentity(left, right) {
  return hasLeaseIdentity(left) && hasLeaseIdentity(right)
    && LEASE_IDENTITY_FIELDS.every((field) => left[field] === right[field]);
}
