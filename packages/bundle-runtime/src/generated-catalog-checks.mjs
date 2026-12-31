export function hybridCoverageErrors(hybridCoverage, officialCompose) {
  const errors = [];
  if ((hybridCoverage._meta?.capabilityCount ?? 0) < 30) {
    errors.push('hybrid coverage should include the Tier 1 and Tier 2 capability registries');
  }
  if (hybridCoverage._meta?.tier1CapabilityCount !== 15) {
    errors.push('hybrid coverage should include 15 Tier 1 capabilities');
  }
  if (hybridCoverage._meta?.tier2CapabilityCount !== 16) {
    errors.push('hybrid coverage should include 16 Tier 2 capabilities');
  }
  for (const capability of hybridCoverage.capabilities ?? []) {
    if (capability.realAzureApiComplete !== false) {
      errors.push(`${capability.id} must not claim realAzureApiComplete until every relevant live Azure API call is conformance-proven`);
    }
    if (
      ![
        'official-emulator-backed-local',
        'facade-plus-local-runtime',
        'metadata-only-control-plane',
        'cloud-validated',
      ].includes(capability.implementationKind)
    ) {
      errors.push(`${capability.id} has an unknown implementation kind`);
    }
    if (capability.cloudValidated === true && capability.knownGaps?.length > 0) {
      errors.push(`${capability.id} is cloudValidated while still declaring known gaps`);
    }
    if (!capability.knownGaps || capability.knownGaps.length === 0) {
      errors.push(`${capability.id} must declare explicit known gaps until exact parity is proven`);
    }
  }
  if (!hybridCoverage._meta?.strictSurfacePolicy?.includes('fail closed')) {
    errors.push('hybrid coverage must document the fail-closed strict surface policy');
  }
  for (const [capabilityId, operations] of Object.entries(hybridCoverage.operations ?? {})) {
    for (const [operationName, operation] of Object.entries(operations ?? {})) {
      if (operation.realAzureApiComplete !== false) {
        errors.push(`${capabilityId}.${operationName} must not claim realAzureApiComplete`);
      }
    }
  }
  for (const requiredImage of [
    'mcr.microsoft.com/azure-storage/azurite',
    'mcr.microsoft.com/azure-messaging/servicebus-emulator:',
    'mcr.microsoft.com/azure-messaging/eventhubs-emulator:',
  ]) {
    if (!officialCompose.includes(requiredImage)) {
      errors.push(`official emulator compose is missing ${requiredImage}`);
    }
  }
  const tier2Analogues = [
    'RDS MySQL',
    'SQS',
    'ElastiCache Redis',
    'Step Functions',
    'Route 53',
    'ALB/NLB',
    'CloudFront',
    'WAF',
    'CloudTrail',
    'EFS',
    'Kinesis Data Streams',
    'Redshift',
    'SSM Parameter Store',
    'DMS',
    'Service Discovery / Cloud Map',
  ];
  for (const awsAnalogue of tier2Analogues) {
    if (!hybridCoverage.capabilities?.some(capability => capability.tier === 2 && capability.awsAnalogue === awsAnalogue)) {
      errors.push(`hybrid coverage missing Tier 2 AWS analogue: ${awsAnalogue}`);
    }
  }
  return errors;
}

export function liveApiCatalogErrors(liveApiCatalog) {
  const errors = [];
  if (liveApiCatalog._meta?.capabilityCount !== 31) {
    errors.push('Azure live API catalog should include all 31 Tier 1/Tier 2 capabilities');
  }
  if ((liveApiCatalog._meta?.callCount ?? 0) < 120) {
    errors.push('Azure live API catalog should include lifecycle calls for each registered resource type');
  }
  for (const call of liveApiCatalog.calls ?? []) {
    if (call.validationState !== 'candidate-until-live-azure-captured') {
      errors.push(`${call.id} must remain candidate until live Azure capture is normalized`);
    }
    if (call.operation === 'CreateOrUpdate') {
      const varianceIds = (call.varianceCases ?? []).map(item => item.id);
      for (const required of ['valid-minimal', 'missing-api-version', 'invalid-location', 'empty-body']) {
        if (!varianceIds.includes(required)) errors.push(`${call.id} missing variance case ${required}`);
      }
    }
  }
  return errors;
}
