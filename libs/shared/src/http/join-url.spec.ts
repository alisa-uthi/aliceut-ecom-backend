import { joinUrl } from './join-url';

describe('joinUrl', () => {
  it('does not double the slash', () => {
    expect(joinUrl('http://es:9200/', '/_cluster/health')).toBe('http://es:9200/_cluster/health');
  });

  it('does not drop the slash', () => {
    expect(joinUrl('http://es:9200', '/_cluster/health')).toBe('http://es:9200/_cluster/health');
  });

  it('strips several trailing slashes', () => {
    expect(joinUrl('http://es:9200///', '/x')).toBe('http://es:9200/x');
  });
});
