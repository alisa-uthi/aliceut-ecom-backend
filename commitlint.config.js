// Conventional Commits per guidelines/git-workflow.md section 7.2 (scope-enum copied verbatim).
// 'payment' is excluded on purpose: a real payment gateway is out of V1 scope (BRD 3.2).
module.exports = {
  extends: ['@commitlint/config-conventional'],
  rules: {
    'type-enum': [2, 'always', ['feat', 'fix', 'refactor', 'test', 'docs', 'style', 'chore', 'ci', 'perf']],
    'scope-enum': [1, 'always', ['auth', 'catalog', 'order', 'cart', 'pricing', 'inventory', 'identity', 'seller', 'admin', 'notifications', 'search', 'workers', 'api', 'database', 'infra', 'docs']],
    'subject-case': [2, 'never', ['start-case', 'pascal-case', 'upper-case']],
    'subject-max-length': [2, 'always', 100],
  },
};
