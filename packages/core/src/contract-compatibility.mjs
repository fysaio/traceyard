import { createHash } from "node:crypto";

export const COMPATIBILITY_ENGINE_VERSION = "compat/1.0.0";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
}

export const DEFAULT_COMPATIBILITY_POLICY = {
  direction: "provider",
  allowAdditiveOptionalResponseProperty: true,
  allowAdditiveRequiredResponseProperty: true,
  allowAdditiveOptionalRequestProperty: true,
  allowRemovedOptionalRequestProperty: false,
  allowRemovedEndpoint: false,
  strictResponseEnumAdditions: false,
  failOnUnsupportedFeatures: true,
};

function parseRawSpec(spec) {
  if (spec && typeof spec === "object" && !Array.isArray(spec)) return spec;
  if (typeof spec === "string") {
    const trimmed = spec.trim();
    if (!trimmed) return { __parseError: "Empty specification." };
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch (err) {
        return { __parseError: `Invalid JSON specification: ${err.message}` };
      }
    }
    return {
      __unsupportedReason:
        "Raw YAML string parsing requires pre-parsed JSON/object input in this runtime.",
    };
  }
  return { __parseError: "Specification must be an object or JSON string." };
}

function resolveJsonPointer(root, ref, seen, invalidReasons, unsupportedFeatures) {
  if (typeof ref !== "string") {
    invalidReasons.push("Non-string $ref encountered.");
    return null;
  }
  if (!ref.startsWith("#/")) {
    unsupportedFeatures.push(`External or non-local $ref is unsupported: ${ref}`);
    return null;
  }
  if (seen.has(ref)) {
    unsupportedFeatures.push(`Cyclic $ref is unsupported: ${ref}`);
    return null;
  }
  const parts = ref
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current = root;
  for (const part of parts) {
    if (!current || typeof current !== "object" || !(part in current)) {
      invalidReasons.push(`Unresolved $ref: ${ref}`);
      return null;
    }
    current = current[part];
  }
  return current;
}

function normalizeSchema(root, raw, seen, invalidReasons, unsupportedFeatures) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    invalidReasons.push("Schema must be an object.");
    return null;
  }
  if ("$ref" in raw) {
    const target = resolveJsonPointer(root, raw.$ref, seen, invalidReasons, unsupportedFeatures);
    if (!target) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(raw.$ref);
    return normalizeSchema(root, target, nextSeen, invalidReasons, unsupportedFeatures);
  }
  for (const unsupportedKey of ["oneOf", "anyOf", "allOf", "not", "discriminator"]) {
    if (unsupportedKey in raw) {
      unsupportedFeatures.push(`Schema keyword "${unsupportedKey}" is not supported.`);
    }
  }
  const type = typeof raw.type === "string" ? raw.type : raw.properties ? "object" : "unknown";
  const required = Array.isArray(raw.required)
    ? [...new Set(raw.required.filter((x) => typeof x === "string"))].sort(compare)
    : [];
  const enumValues = Array.isArray(raw.enum) ? [...raw.enum].map((v) => String(v)).sort(compare) : null;
  const properties = {};
  if (raw.properties && typeof raw.properties === "object") {
    for (const key of Object.keys(raw.properties).sort(compare)) {
      properties[key] = normalizeSchema(
        root,
        raw.properties[key],
        seen,
        invalidReasons,
        unsupportedFeatures,
      );
    }
  }
  const items = raw.items
    ? normalizeSchema(root, raw.items, seen, invalidReasons, unsupportedFeatures)
    : null;

  return {
    type,
    ...(raw.format ? { format: String(raw.format) } : {}),
    nullable: Boolean(raw.nullable),
    required,
    ...(enumValues ? { enum: enumValues } : {}),
    properties,
    ...(items ? { items } : {}),
  };
}

function resolveObjectOrRef(root, obj, invalidReasons, unsupportedFeatures) {
  if (!obj || typeof obj !== "object") return obj;
  if ("$ref" in obj) {
    return resolveJsonPointer(root, obj.$ref, new Set(), invalidReasons, unsupportedFeatures);
  }
  return obj;
}

export function normalizeOpenApiSpec(rawInput) {
  const invalidReasons = [];
  const unsupportedFeatures = [];
  const raw = parseRawSpec(rawInput);

  if (raw?.__parseError) {
    return { valid: false, invalidReasons: [raw.__parseError], unsupportedFeatures: [], normalized: null, fingerprint: null };
  }
  if (raw?.__unsupportedReason) {
    return { valid: false, invalidReasons: [], unsupportedFeatures: [raw.__unsupportedReason], normalized: null, fingerprint: null };
  }
  if (typeof raw.openapi !== "string" || !/^3\.(0|1)\./.test(raw.openapi)) {
    if (raw.swagger) {
      unsupportedFeatures.push(`Swagger version "${raw.swagger}" is unsupported; use OpenAPI 3.x.`);
    } else {
      invalidReasons.push("Missing or invalid OpenAPI 3.x 'openapi' version field.");
    }
  }
  if (!raw.paths || typeof raw.paths !== "object" || Array.isArray(raw.paths)) {
    invalidReasons.push("OpenAPI specification must define a 'paths' object.");
  }

  const operations = {};
  const httpMethods = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

  if (raw.paths && typeof raw.paths === "object" && !Array.isArray(raw.paths)) {
    for (const pathKey of Object.keys(raw.paths).sort(compare)) {
      const pathItem = raw.paths[pathKey];
      if (!pathItem || typeof pathItem !== "object") continue;
      const pathParams = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
      for (const methodKey of Object.keys(pathItem).sort(compare)) {
        const lowerMethod = methodKey.toLowerCase();
        if (!httpMethods.has(lowerMethod)) continue;
        const op = pathItem[methodKey];
        if (!op || typeof op !== "object") continue;
        const opKey = `${lowerMethod.toUpperCase()} ${pathKey}`;

        const allParams = [...pathParams, ...(Array.isArray(op.parameters) ? op.parameters : [])];
        const parameters = {};
        for (const pRaw of allParams) {
          const p = resolveObjectOrRef(raw, pRaw, invalidReasons, unsupportedFeatures);
          if (!p || !p.name || !p.in) continue;
          const pKey = `${p.in}:${p.name}`;
          parameters[pKey] = {
            name: String(p.name),
            in: String(p.in),
            required: Boolean(p.required || p.in === "path"),
            schema: p.schema
              ? normalizeSchema(raw, p.schema, new Set(), invalidReasons, unsupportedFeatures)
              : null,
          };
        }

        let requestBody = null;
        if (op.requestBody) {
          const rb = resolveObjectOrRef(raw, op.requestBody, invalidReasons, unsupportedFeatures);
          if (rb && rb.content && typeof rb.content === "object") {
            const mediaTypes = {};
            for (const mt of Object.keys(rb.content).sort(compare)) {
              mediaTypes[mt] = rb.content[mt]?.schema
                ? normalizeSchema(
                    raw,
                    rb.content[mt].schema,
                    new Set(),
                    invalidReasons,
                    unsupportedFeatures,
                  )
                : null;
            }
            requestBody = {
              required: Boolean(rb.required),
              content: mediaTypes,
            };
          }
        }

        const responses = {};
        if (op.responses && typeof op.responses === "object") {
          for (const status of Object.keys(op.responses).sort(compare)) {
            const res = resolveObjectOrRef(
              raw,
              op.responses[status],
              invalidReasons,
              unsupportedFeatures,
            );
            if (!res) continue;
            const mediaTypes = {};
            if (res.content && typeof res.content === "object") {
              for (const mt of Object.keys(res.content).sort(compare)) {
                mediaTypes[mt] = res.content[mt]?.schema
                  ? normalizeSchema(
                      raw,
                      res.content[mt].schema,
                      new Set(),
                      invalidReasons,
                      unsupportedFeatures,
                    )
                  : null;
              }
            }
            responses[status] = { content: mediaTypes };
          }
        }

        operations[opKey] = {
          operationId: op.operationId ? String(op.operationId) : null,
          parameters,
          requestBody,
          responses,
          security: Array.isArray(op.security) ? op.security : null,
        };
      }
    }
  }

  const normalized = {
    openapi: raw.openapi ?? null,
    operations,
  };
  const valid = invalidReasons.length === 0;
  const fingerprint = valid ? sha256(canonicalJson(normalized)) : null;
  return {
    valid,
    invalidReasons: [...new Set(invalidReasons)].sort(compare),
    unsupportedFeatures: [...new Set(unsupportedFeatures)].sort(compare),
    normalized: valid ? normalized : null,
    fingerprint,
  };
}

function compareSchemas(base, cand, role, location, policy, findings) {
  if (!base && !cand) return;
  if (!base && cand) {
    findings.push({
      code: "SCHEMA_ADDED",
      severity: "non_breaking",
      direction: policy.direction,
      location,
      message: `Schema added at ${location}.`,
      after: cand,
    });
    return;
  }
  if (base && !cand) {
    findings.push({
      code: "SCHEMA_REMOVED",
      severity: "breaking",
      direction: policy.direction,
      location,
      message: `Schema removed at ${location}.`,
      before: base,
    });
    return;
  }

  if (base.type !== cand.type) {
    findings.push({
      code: "PROPERTY_TYPE_CHANGED",
      severity: "breaking",
      direction: policy.direction,
      location,
      message: `Type changed from "${base.type}" to "${cand.type}" at ${location}.`,
      before: base.type,
      after: cand.type,
    });
    return;
  }

  // Enum comparison
  if (base.enum || cand.enum) {
    const baseEnum = new Set(base.enum ?? []);
    const candEnum = new Set(cand.enum ?? []);
    for (const val of baseEnum) {
      if (!candEnum.has(val)) {
        findings.push({
          code: "ENUM_VALUE_REMOVED",
          severity: "breaking",
          direction: policy.direction,
          location,
          message: `Enum value "${val}" was removed at ${location}.`,
          before: val,
        });
      }
    }
    for (const val of candEnum) {
      if (!baseEnum.has(val)) {
        const isBreaking =
          role === "response" && policy.strictResponseEnumAdditions;
        findings.push({
          code: "ENUM_VALUE_ADDED",
          severity: isBreaking ? "breaking" : "non_breaking",
          direction: policy.direction,
          location,
          message: `Enum value "${val}" was added at ${location}.`,
          after: val,
        });
      }
    }
  }

  // Object properties & required fields
  const baseReq = new Set(base.required ?? []);
  const candReq = new Set(cand.required ?? []);
  const baseProps = base.properties ?? {};
  const candProps = cand.properties ?? {};
  const allPropKeys = [...new Set([...Object.keys(baseProps), ...Object.keys(candProps)])].sort(
    compare,
  );

  for (const prop of allPropKeys) {
    const propLoc = `${location}.properties.${prop}`;
    const inBase = prop in baseProps;
    const inCand = prop in candProps;

    if (!inBase && inCand) {
      const isRequired = candReq.has(prop);
      if (role === "request") {
        const breaking = isRequired || !policy.allowAdditiveOptionalRequestProperty;
        findings.push({
          code: isRequired ? "REQUEST_REQUIRED_PROPERTY_ADDED" : "REQUEST_OPTIONAL_PROPERTY_ADDED",
          severity: breaking ? "breaking" : "non_breaking",
          direction: policy.direction,
          location: propLoc,
          message: `${isRequired ? "Required" : "Optional"} request property "${prop}" added at ${location}.`,
          after: candProps[prop],
        });
      } else {
        const breaking = isRequired
          ? !policy.allowAdditiveRequiredResponseProperty
          : !policy.allowAdditiveOptionalResponseProperty;
        findings.push({
          code: isRequired ? "RESPONSE_REQUIRED_PROPERTY_ADDED" : "RESPONSE_OPTIONAL_PROPERTY_ADDED",
          severity: breaking ? "breaking" : "non_breaking",
          direction: policy.direction,
          location: propLoc,
          message: `${isRequired ? "Required" : "Optional"} response property "${prop}" added at ${location}.`,
          after: candProps[prop],
        });
      }
      continue;
    }

    if (inBase && !inCand) {
      const wasRequired = baseReq.has(prop);
      if (role === "request") {
        const breaking = wasRequired || !policy.allowRemovedOptionalRequestProperty;
        findings.push({
          code: "REQUEST_PROPERTY_REMOVED",
          severity: breaking ? "breaking" : "non_breaking",
          direction: policy.direction,
          location: propLoc,
          message: `Request property "${prop}" was removed at ${location}.`,
          before: baseProps[prop],
        });
      } else {
        findings.push({
          code: wasRequired
            ? "RESPONSE_REQUIRED_PROPERTY_REMOVED"
            : "RESPONSE_OPTIONAL_PROPERTY_REMOVED",
          severity: "breaking",
          direction: policy.direction,
          location: propLoc,
          message: `${wasRequired ? "Required" : "Optional"} response property "${prop}" was removed at ${location}.`,
          before: baseProps[prop],
        });
      }
      continue;
    }

    // Both exist: check required transition & recurse
    const wasReq = baseReq.has(prop);
    const isReq = candReq.has(prop);
    if (!wasReq && isReq && role === "request") {
      findings.push({
        code: "REQUEST_PROPERTY_BECAME_REQUIRED",
        severity: "breaking",
        direction: policy.direction,
        location: propLoc,
        message: `Request property "${prop}" changed from optional to required.`,
        before: false,
        after: true,
      });
    } else if (wasReq && !isReq && role === "response") {
      findings.push({
        code: "RESPONSE_PROPERTY_BECAME_OPTIONAL",
        severity: "breaking",
        direction: policy.direction,
        location: propLoc,
        message: `Response property "${prop}" changed from required to optional.`,
        before: true,
        after: false,
      });
    }
    compareSchemas(baseProps[prop], candProps[prop], role, propLoc, policy, findings);
  }

  if (base.items || cand.items) {
    compareSchemas(base.items, cand.items, role, `${location}.items`, policy, findings);
  }
}

export function compareOpenApiSpecs(baseRaw, candidateRaw, policyInput = {}) {
  const policy = { ...DEFAULT_COMPATIBILITY_POLICY, ...policyInput };
  const policyFingerprint = sha256(canonicalJson(policy));

  const baseNorm = normalizeOpenApiSpec(baseRaw);
  const candNorm = normalizeOpenApiSpec(candidateRaw);

  const invalidReasons = [...baseNorm.invalidReasons, ...candNorm.invalidReasons];
  const unsupportedFeatures = [
    ...new Set([...baseNorm.unsupportedFeatures, ...candNorm.unsupportedFeatures]),
  ].sort(compare);

  if (invalidReasons.length > 0) {
    return {
      engineVersion: COMPATIBILITY_ENGINE_VERSION,
      contractType: "openapi",
      outcome: "invalid_specification",
      direction: policy.direction,
      policyFingerprint,
      baseFingerprint: baseNorm.fingerprint,
      candidateFingerprint: candNorm.fingerprint,
      findings: invalidReasons.map((msg) => ({
        code: "INVALID_SPECIFICATION",
        severity: "invalid",
        direction: policy.direction,
        location: "spec",
        message: msg,
      })),
      unsupportedFeatures,
      invalidReasons,
      summary: `Invalid OpenAPI specification: ${invalidReasons[0]}`,
    };
  }

  if (unsupportedFeatures.length > 0 && policy.failOnUnsupportedFeatures) {
    return {
      engineVersion: COMPATIBILITY_ENGINE_VERSION,
      contractType: "openapi",
      outcome: "unsupported_feature",
      direction: policy.direction,
      policyFingerprint,
      baseFingerprint: baseNorm.fingerprint,
      candidateFingerprint: candNorm.fingerprint,
      findings: unsupportedFeatures.map((msg) => ({
        code: "UNSUPPORTED_FEATURE",
        severity: "unsupported",
        direction: policy.direction,
        location: "spec",
        message: msg,
      })),
      unsupportedFeatures,
      invalidReasons: [],
      summary: `Unsupported OpenAPI feature: ${unsupportedFeatures[0]}`,
    };
  }

  const findings = [];
  const baseOps = baseNorm.normalized.operations;
  const candOps = candNorm.normalized.operations;
  const allOps = [...new Set([...Object.keys(baseOps), ...Object.keys(candOps)])].sort(compare);

  for (const opKey of allOps) {
    const bOp = baseOps[opKey];
    const cOp = candOps[opKey];
    if (!bOp && cOp) {
      findings.push({
        code: "OPERATION_ADDED",
        severity: "non_breaking",
        direction: policy.direction,
        location: opKey,
        message: `Endpoint ${opKey} was added.`,
      });
      continue;
    }
    if (bOp && !cOp) {
      findings.push({
        code: "OPERATION_REMOVED",
        severity: policy.allowRemovedEndpoint ? "non_breaking" : "breaking",
        direction: policy.direction,
        location: opKey,
        message: `Endpoint ${opKey} was removed.`,
      });
      continue;
    }

    // Parameters
    const allParams = [
      ...new Set([...Object.keys(bOp.parameters), ...Object.keys(cOp.parameters)]),
    ].sort(compare);
    for (const pKey of allParams) {
      const bp = bOp.parameters[pKey];
      const cp = cOp.parameters[pKey];
      const pLoc = `${opKey}.parameters.${pKey}`;
      if (!bp && cp) {
        findings.push({
          code: cp.required ? "REQUIRED_PARAMETER_ADDED" : "OPTIONAL_PARAMETER_ADDED",
          severity: cp.required ? "breaking" : "non_breaking",
          direction: policy.direction,
          location: pLoc,
          message: `${cp.required ? "Required" : "Optional"} parameter "${cp.name}" (${cp.in}) added.`,
        });
      } else if (bp && !cp) {
        findings.push({
          code: "PARAMETER_REMOVED",
          severity: "breaking",
          direction: policy.direction,
          location: pLoc,
          message: `Parameter "${bp.name}" (${bp.in}) removed.`,
        });
      } else if (bp && cp) {
        if (!bp.required && cp.required) {
          findings.push({
            code: "PARAMETER_BECAME_REQUIRED",
            severity: "breaking",
            direction: policy.direction,
            location: pLoc,
            message: `Parameter "${cp.name}" (${cp.in}) became required.`,
          });
        }
        compareSchemas(bp.schema, cp.schema, "request", `${pLoc}.schema`, policy, findings);
      }
    }

    // RequestBody
    if (bOp.requestBody || cOp.requestBody) {
      const bContent = bOp.requestBody?.content ?? {};
      const cContent = cOp.requestBody?.content ?? {};
      for (const mt of [...new Set([...Object.keys(bContent), ...Object.keys(cContent)])].sort(
        compare,
      )) {
        compareSchemas(
          bContent[mt] ?? null,
          cContent[mt] ?? null,
          "request",
          `${opKey}.requestBody.${mt}`,
          policy,
          findings,
        );
      }
    }

    // Responses
    const allStatuses = [
      ...new Set([...Object.keys(bOp.responses), ...Object.keys(cOp.responses)]),
    ].sort(compare);
    for (const status of allStatuses) {
      const br = bOp.responses[status];
      const cr = cOp.responses[status];
      const rLoc = `${opKey}.responses.${status}`;
      if (!br && cr) {
        findings.push({
          code: "RESPONSE_STATUS_ADDED",
          severity: "non_breaking",
          direction: policy.direction,
          location: rLoc,
          message: `Response status ${status} added to ${opKey}.`,
        });
        continue;
      }
      if (br && !cr) {
        findings.push({
          code: "RESPONSE_STATUS_REMOVED",
          severity: "breaking",
          direction: policy.direction,
          location: rLoc,
          message: `Response status ${status} removed from ${opKey}.`,
        });
        continue;
      }
      const bContent = br.content ?? {};
      const cContent = cr.content ?? {};
      for (const mt of [...new Set([...Object.keys(bContent), ...Object.keys(cContent)])].sort(
        compare,
      )) {
        compareSchemas(
          bContent[mt] ?? null,
          cContent[mt] ?? null,
          "response",
          `${rLoc}.${mt}`,
          policy,
          findings,
        );
      }
    }
  }

  const breakingCount = findings.filter((f) => f.severity === "breaking").length;
  const outcome = breakingCount > 0 ? "incompatible" : "compatible";
  const summary =
    breakingCount > 0
      ? `Incompatible (${breakingCount} breaking finding${breakingCount === 1 ? "" : "s"}).`
      : `Compatible (${findings.length} non-breaking finding${findings.length === 1 ? "" : "s"}).`;

  return {
    engineVersion: COMPATIBILITY_ENGINE_VERSION,
    contractType: "openapi",
    outcome,
    direction: policy.direction,
    policyFingerprint,
    baseFingerprint: baseNorm.fingerprint,
    candidateFingerprint: candNorm.fingerprint,
    findings,
    unsupportedFeatures,
    invalidReasons: [],
    summary,
  };
}

const ADAPTERS = {
  openapi: {
    type: "openapi",
    normalize: normalizeOpenApiSpec,
    compare: compareOpenApiSpecs,
  },
  json_schema: {
    type: "json_schema",
    normalize(rawInput) {
      const raw = parseRawSpec(rawInput);
      if (raw?.__parseError || raw?.__unsupportedReason) {
        return {
          valid: false,
          invalidReasons: raw.__parseError ? [raw.__parseError] : [],
          unsupportedFeatures: raw.__unsupportedReason ? [raw.__unsupportedReason] : [],
          normalized: null,
          fingerprint: null,
        };
      }
      const invalidReasons = [];
      const unsupportedFeatures = [];
      const normalized = normalizeSchema(raw, raw, new Set(), invalidReasons, unsupportedFeatures);
      return {
        valid: invalidReasons.length === 0,
        invalidReasons,
        unsupportedFeatures,
        normalized,
        fingerprint: invalidReasons.length === 0 ? sha256(canonicalJson(normalized)) : null,
      };
    },
    compare(baseRaw, candRaw, policyInput = {}) {
      const policy = { ...DEFAULT_COMPATIBILITY_POLICY, ...policyInput };
      const policyFingerprint = sha256(canonicalJson(policy));
      const b = this.normalize(baseRaw);
      const c = this.normalize(candRaw);
      const invalidReasons = [...b.invalidReasons, ...c.invalidReasons];
      const unsupportedFeatures = [...new Set([...b.unsupportedFeatures, ...c.unsupportedFeatures])];
      if (invalidReasons.length > 0) {
        return {
          engineVersion: COMPATIBILITY_ENGINE_VERSION,
          contractType: "json_schema",
          outcome: "invalid_specification",
          direction: policy.direction,
          policyFingerprint,
          baseFingerprint: b.fingerprint,
          candidateFingerprint: c.fingerprint,
          findings: invalidReasons.map((m) => ({
            code: "INVALID_SPECIFICATION",
            severity: "invalid",
            direction: policy.direction,
            location: "$",
            message: m,
          })),
          unsupportedFeatures,
          invalidReasons,
          summary: `Invalid JSON Schema: ${invalidReasons[0]}`,
        };
      }
      if (unsupportedFeatures.length > 0 && policy.failOnUnsupportedFeatures) {
        return {
          engineVersion: COMPATIBILITY_ENGINE_VERSION,
          contractType: "json_schema",
          outcome: "unsupported_feature",
          direction: policy.direction,
          policyFingerprint,
          baseFingerprint: b.fingerprint,
          candidateFingerprint: c.fingerprint,
          findings: unsupportedFeatures.map((m) => ({
            code: "UNSUPPORTED_FEATURE",
            severity: "unsupported",
            direction: policy.direction,
            location: "$",
            message: m,
          })),
          unsupportedFeatures,
          invalidReasons: [],
          summary: `Unsupported JSON Schema feature: ${unsupportedFeatures[0]}`,
        };
      }
      const findings = [];
      compareSchemas(b.normalized, c.normalized, "response", "$", policy, findings);
      const breaking = findings.filter((f) => f.severity === "breaking").length;
      return {
        engineVersion: COMPATIBILITY_ENGINE_VERSION,
        contractType: "json_schema",
        outcome: breaking > 0 ? "incompatible" : "compatible",
        direction: policy.direction,
        policyFingerprint,
        baseFingerprint: b.fingerprint,
        candidateFingerprint: c.fingerprint,
        findings,
        unsupportedFeatures,
        invalidReasons: [],
        summary: breaking > 0 ? `Incompatible (${breaking} breaking).` : "Compatible.",
      };
    },
  },
};

export function getContractAdapter(contractType) {
  return ADAPTERS[contractType] ?? null;
}

export function normalizeContractSpec(contractType, rawSpec) {
  const adapter = getContractAdapter(contractType);
  if (!adapter) {
    const raw = parseRawSpec(rawSpec);
    if (raw?.__parseError) {
      return {
        valid: false,
        invalidReasons: [raw.__parseError],
        unsupportedFeatures: [],
        normalized: null,
        fingerprint: null,
      };
    }
    const fingerprint = sha256(canonicalJson(raw));
    return {
      valid: true,
      invalidReasons: [],
      unsupportedFeatures: [`Compatibility adapter for "${contractType}" is not yet implemented.`],
      normalized: raw,
      fingerprint,
    };
  }
  return adapter.normalize(rawSpec);
}

export function assessContractCompatibility(contractType, baseSpec, candidateSpec, policy = {}) {
  const adapter = getContractAdapter(contractType);
  if (!adapter) {
    return {
      engineVersion: COMPATIBILITY_ENGINE_VERSION,
      contractType,
      outcome: "unsupported_feature",
      direction: policy.direction ?? "provider",
      policyFingerprint: sha256(canonicalJson({ ...DEFAULT_COMPATIBILITY_POLICY, ...policy })),
      baseFingerprint: null,
      candidateFingerprint: null,
      findings: [
        {
          code: "UNSUPPORTED_CONTRACT_TYPE",
          severity: "unsupported",
          direction: policy.direction ?? "provider",
          location: "contract",
          message: `Compatibility adapter for "${contractType}" is not implemented.`,
        },
      ],
      unsupportedFeatures: [`Compatibility adapter for "${contractType}" is not implemented.`],
      invalidReasons: [],
      summary: `Unsupported contract type: ${contractType}.`,
    };
  }
  return adapter.compare(baseSpec, candidateSpec, policy);
}
