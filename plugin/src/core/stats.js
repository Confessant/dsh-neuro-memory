// Deterministic Beta-distribution helpers for the Bayesian policy gate.
// Pure math only: no randomness, no sampling. Credible intervals are posterior quantiles.

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012,
  9.9843695780195716e-6, 1.5056327351493116e-7,
]

export function logGamma(x) {
  if (x <= 0) return Infinity
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x)
  const z = x - 1
  let a = 0.99999999999980993
  const t = z + 7.5
  for (let i = 0; i < LANCZOS.length; i += 1) a += LANCZOS[i] / (z + i + 1)
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(a)
}

export function logBeta(a, b) {
  return logGamma(a) + logGamma(b) - logGamma(a + b)
}

/** Continued fraction for the incomplete beta function (Numerical Recipes betacf). */
function betaContinuedFraction(a, b, x) {
  const MAX_ITER = 300
  const EPS = 3e-12
  const FPMIN = 1e-300
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < FPMIN) d = FPMIN
  d = 1 / d
  let h = d
  for (let m = 1; m <= MAX_ITER; m += 1) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < FPMIN) d = FPMIN
    c = 1 + aa / c
    if (Math.abs(c) < FPMIN) c = FPMIN
    d = 1 / d
    const delta = d * c
    h *= delta
    if (Math.abs(delta - 1) < EPS) break
  }
  return h
}

/** Regularized incomplete beta I_x(a, b) = P(Beta(a,b) <= x). */
export function betaCdf(x, a, b) {
  if (!(a > 0) || !(b > 0)) return NaN
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0
  if (x <= 0) return 0
  if (x >= 1) return 1
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x))
  if (x < (a + 1) / (a + b + 2)) return (bt * betaContinuedFraction(a, b, x)) / a
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b
}

/** Upper tail P(Beta(a,b) > x). */
export function betaTail(x, a, b) {
  return 1 - betaCdf(x, a, b)
}

export function betaQuantile(p, a, b) {
  if (!(p > 0) || p >= 1) return p >= 1 ? 1 : 0
  let lo = 0
  let hi = 1
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2
    if (betaCdf(mid, a, b) < p) lo = mid
    else hi = mid
  }
  return (lo + hi) / 2
}

export function betaMean(a, b) {
  return a / (a + b)
}

/**
 * Posterior summary for `successes` out of `n` Bernoulli observations with a Beta(priorA, priorB) prior.
 * value = posterior mean; [lo, hi] = equal-tailed 90% credible interval; sd = posterior sd.
 */
export function betaSummary(successes, n, priorA = 1, priorB = 1) {
  const s = Number.isFinite(successes) ? Math.max(0, successes) : 0
  const total = Number.isFinite(n) ? Math.max(s, n) : s
  const a = priorA + s
  const b = priorB + (total - s)
  const mean = a / (a + b)
  const variance = (a * b) / ((a + b) ** 2 * (a + b + 1))
  return {
    n: total,
    successes: s,
    posterior: { a, b },
    value: mean,
    lo: betaQuantile(0.05, a, b),
    hi: betaQuantile(0.95, a, b),
    sd: Math.sqrt(variance),
  }
}

export function median(values) {
  const list = values.filter(v => Number.isFinite(v)).slice().sort((a, b) => a - b)
  if (list.length === 0) return 0
  const mid = Math.floor(list.length / 2)
  return list.length % 2 === 0 ? (list[mid - 1] + list[mid]) / 2 : list[mid]
}
