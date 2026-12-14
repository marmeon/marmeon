import { fromMjml, html, MjmlError, mjml, type MailLayout, type Mjml } from '@marmeon/mail';
import { Suspense, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { embedMjml, MjmlBody, MjmlColumn, MjmlDocument, MjmlRaw, MjmlSection, MjmlText, toMjml } from './mail.ts';

// `crypto.randomUUID` is stubbed only while `fixed.uuid` is set, so a test can know the nonce a forger would need.
const fixed = vi.hoisted(() => ({ uuid: null as string | null, calls: 0 }));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();

  return {
    ...actual,
    randomUUID: () => {
      fixed.calls++;

      return fixed.uuid ?? actual.randomUUID();
    },
  };
});

const NONCE = 'f'.repeat(32);

function withKnownNonce<T>(run: () => T): T {
  fixed.uuid = `${'f'.repeat(8)}-ffff-ffff-ffff-${'f'.repeat(12)}`;
  try {
    return run();
  } finally {
    fixed.uuid = null;
  }
}

function Layout({ preview, children }: { preview: string; children?: ReactNode }) {
  return (
    <MjmlDocument>
      <MjmlBody>
        <MjmlSection>
          <MjmlColumn>
            <MjmlText>{preview}</MjmlText>
            {children}
          </MjmlColumn>
        </MjmlSection>
      </MjmlBody>
    </MjmlDocument>
  );
}

describe('embedMjml', () => {
  it('puts an Mjml body into the frame, escaped by its template', async () => {
    const out = toMjml(Layout, { preview: 'p', children: embedMjml(mjml`<mj-text>${'<b>x</b>'}</mj-text>`) });
    const { html: compiled } = await fromMjml(out);

    expect(compiled).toContain('&lt;b&gt;x');
    expect(compiled).not.toContain('<b>x</b>');
    expect(compiled).not.toContain('marmeon-embed');
  });

  it('draws a new nonce for every toMjml call', () => {
    const before = fixed.calls;

    toMjml(Layout, { preview: 'p', children: embedMjml(mjml`<mj-text>a</mj-text>`) });
    toMjml(Layout, { preview: 'p', children: embedMjml(mjml`<mj-text>a</mj-text>`) });

    expect(fixed.calls - before).toBe(2);
  });

  it('places two bodies in order', () => {
    const out = String(
      toMjml(Layout, {
        preview: 'p',
        children: (
          <>
            {embedMjml(mjml`<mj-text>first</mj-text>`)}
            {embedMjml(mjml`<mj-text>second</mj-text>`)}
          </>
        ),
      }),
    );

    expect(out.indexOf('first')).toBeGreaterThan(out.indexOf('>p<'));
    expect(out.indexOf('second')).toBeGreaterThan(out.indexOf('first'));
  });

  it('keeps `$` patterns in a body as text', () => {
    const out = String(toMjml(Layout, { preview: 'p', children: embedMjml(mjml`<mj-text>$&amp; $1 $$</mj-text>`) }));

    expect(out).toContain('<mj-text>$&amp; $1 $$</mj-text>');
  });

  it('gives the body as a fragment when the view is only the embed', () => {
    const out = String(toMjml(embedMjml(mjml`<mj-text>a</mj-text>`)));

    expect(out.startsWith('<mj-text')).toBe(true);
  });

  it('leaves text and attribute values holding the exact marker escaped, and places the part only where embedMjml stood', () => {
    const marker = `<marmeon-embed-${NONCE}-0></marmeon-embed-${NONCE}-0>`;
    const out = withKnownNonce(() =>
      String(
        toMjml(
          <MjmlDocument>
            <MjmlBody>
              <MjmlSection>
                <MjmlColumn>
                  <MjmlText cssClass={marker}>{marker}</MjmlText>
                  {embedMjml(mjml`<mj-text>real</mj-text>`)}
                </MjmlColumn>
              </MjmlSection>
            </MjmlBody>
          </MjmlDocument>,
        ),
      ),
    );

    expect(out).toContain(`&lt;marmeon-embed-${NONCE}-0&gt;`);
    expect(out.match(/&lt;marmeon-embed-/g)).toHaveLength(2);
    expect(out.match(/real/g)).toHaveLength(1);
    expect(out).not.toContain(marker);
  });

  it('refuses a frame that renders its children twice', () => {
    const Twice = ({ children }: { children?: ReactNode }) => (
      <>
        {children}
        {children}
      </>
    );

    expect(() => toMjml(Twice, { children: embedMjml(mjml`<mj-text>a</mj-text>`) })).toThrow(
      /was rendered twice: the frame must render its children exactly once/,
    );
  });

  it('refuses a marker with another nonce in raw markup', () => {
    const forged = '<marmeon-embed-00000000000000000000000000000000-0></marmeon-embed-00000000000000000000000000000000-0>';

    expect(() =>
      toMjml(
        <MjmlDocument>
          <MjmlBody>
            <MjmlSection>
              <MjmlColumn>
                <MjmlRaw dangerouslySetInnerHTML={{ __html: forged }} />
              </MjmlColumn>
            </MjmlSection>
          </MjmlBody>
        </MjmlDocument>,
      ),
    ).toThrow(/holds a marmeon-embed- tag that embedMjml\(…\) did not write/);
  });

  it('refuses a second marker with the right nonce in raw markup, even one placed after the real one', () => {
    const forged = `<marmeon-embed-${NONCE}-0></marmeon-embed-${NONCE}-0>`;
    const view = () => (
      <MjmlDocument>
        <MjmlBody>
          <MjmlSection>
            <MjmlColumn>
              {embedMjml(mjml`<mj-text>real</mj-text>`)}
              <MjmlRaw dangerouslySetInnerHTML={{ __html: forged }} />
            </MjmlColumn>
          </MjmlSection>
        </MjmlBody>
      </MjmlDocument>
    );

    expect(() => withKnownNonce(() => toMjml(view, {}))).toThrow(MjmlError);
    expect(() => withKnownNonce(() => toMjml(view, {}))).toThrow(/the marker of an embedMjml\(…\) 2 times/);
  });

  it('refuses a marker with the right nonce that names no part', () => {
    const forged = `<marmeon-embed-${NONCE}-5></marmeon-embed-${NONCE}-5>`;
    const view = () => (
      <MjmlDocument>
        <MjmlBody>
          <MjmlSection>
            <MjmlColumn>
              <MjmlRaw dangerouslySetInnerHTML={{ __html: forged }} />
            </MjmlColumn>
          </MjmlSection>
        </MjmlBody>
      </MjmlDocument>
    );

    expect(() => withKnownNonce(() => toMjml(view, {}))).toThrow(/marker that no embedMjml\(…\) wrote/);
  });

  it('throws outside toMjml', () => {
    expect(() => renderToStaticMarkup(embedMjml(mjml`<mj-text>a</mj-text>`))).toThrow(TypeError);
    expect(() => renderToStaticMarkup(embedMjml(mjml`<mj-text>a</mj-text>`))).toThrow(/renders only inside toMjml/);
  });

  it('refuses a body that is not an Mjml', () => {
    expect(() => embedMjml(html`<p/>` as never)).toThrow(TypeError);
    expect(() => embedMjml('<mj-text>x</mj-text>' as never)).toThrow(TypeError);
  });

  it('refuses a marker whose closing tag names another index', () => {
    const forged = `<marmeon-embed-${NONCE}-0></marmeon-embed-${NONCE}-1>`;
    const view = () => (
      <MjmlDocument>
        <MjmlBody>
          <MjmlSection>
            <MjmlColumn>
              {embedMjml(mjml`<mj-text>real</mj-text>`)}
              <MjmlRaw dangerouslySetInnerHTML={{ __html: forged }} />
            </MjmlColumn>
          </MjmlSection>
        </MjmlBody>
      </MjmlDocument>
    );

    expect(() => withKnownNonce(() => toMjml(view, {}))).toThrow(/did not write/);
  });

  it('places the result of a toMjml that holds an embed itself', () => {
    const inner = toMjml(embedMjml(mjml`<mj-text>inner</mj-text>`));
    const out = String(toMjml(Layout, { preview: 'p', children: embedMjml(inner) }));

    expect(out.match(/inner/g)).toHaveLength(1);
    expect(out).not.toContain('marmeon-embed');
  });

  it('works as the frame of a MailLayout binding', async () => {
    const layout: MailLayout = {
      frame: ({ preview, body }) => toMjml(Layout, { preview, children: embedMjml(body) }),
    };
    const frame: Mjml = await layout.frame({ locale: 'en', preview: 'Hello', body: mjml`<mj-text>${'<i>b</i>'}</mj-text>` });
    const { html: compiled } = await fromMjml(frame);

    expect(compiled).toContain('Hello');
    expect(compiled).toContain('&lt;i&gt;b');
    expect(compiled).not.toContain('marmeon-embed');
  });

  describe('a render that leaves the body out fails closed', () => {
    const Boom = (): ReactNode => {
      throw new Error('boom');
    };
    const Hang = (): ReactNode => {
      throw new Promise(() => {});
    };
    const fallback = <MjmlText>fallback</MjmlText>;

    it('refuses a <Suspense> that falls back before the children', () => {
      const Frame = ({ children }: { children?: ReactNode }) => (
        <Layout preview="p">
          <Suspense fallback={fallback}>
            <Boom />
            {children}
          </Suspense>
        </Layout>
      );

      expect(() => toMjml(Frame, { children: embedMjml(mjml`<mj-text>secret</mj-text>`) })).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('refuses a frame that forgets its children', () => {
      const Frame = (_: { children?: ReactNode }) => <Layout preview="p" />;

      expect(() => toMjml(Frame, { children: embedMjml(mjml`<mj-text>secret</mj-text>`) })).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('refuses a body rendered twice inside a <Suspense>', () => {
      const Frame = ({ children }: { children?: ReactNode }) => (
        <Layout preview="p">
          <Suspense fallback={fallback}>
            {children}
            {children}
          </Suspense>
        </Layout>
      );

      expect(() => toMjml(Frame, { children: embedMjml(mjml`<mj-text>secret</mj-text>`) })).toThrow(/was rendered twice/);
    });

    it('refuses a body whose markup a suspended sibling dropped, with a message of its own', () => {
      const Frame = ({ children }: { children?: ReactNode }) => (
        <Layout preview="p">
          <Suspense fallback={fallback}>
            {children}
            <Hang />
          </Suspense>
        </Layout>
      );

      expect(() => toMjml(Frame, { children: embedMjml(mjml`<mj-text>secret</mj-text>`) })).toThrow(/is missing from the markup/);
    });

    it('registers an embed made while the view renders', () => {
      const View = () => {
        embedMjml(mjml`<mj-text>made and dropped</mj-text>`);

        return <Layout preview="p" />;
      };

      expect(() => toMjml(View, {})).toThrow(/did not render the body of an embedMjml/);
    });

    const Drop = (_: { children?: ReactNode }) => <Layout preview="p" />;

    it('finds an embed four elements deep under a <Suspense> that falls back', () => {
      expect(() =>
        toMjml(
          <MjmlDocument>
            <MjmlBody>
              <MjmlSection>
                <MjmlColumn>
                  <Suspense fallback={fallback}>
                    <Boom />
                    {embedMjml(mjml`<mj-text>secret</mj-text>`)}
                  </Suspense>
                </MjmlColumn>
              </MjmlSection>
            </MjmlBody>
          </MjmlDocument>,
        ),
      ).toThrow(/did not render the body of an embedMjml/);
    });

    it('finds an embed in nested props objects, arrays and fragments', () => {
      const Frame = (_: { sections: { items: { content: ReactNode }[] }[] }) => <Layout preview="p" />;
      const content = (
        <>
          <>{embedMjml(mjml`<mj-text>secret</mj-text>`)}</>
        </>
      );

      expect(() => toMjml(Frame, { sections: [{ items: [{ content }] }] })).toThrow(/did not render the body of an embedMjml/);
    });

    it('finds an embed in an object without a prototype', () => {
      const holder = Object.assign(Object.create(null) as { content?: ReactNode }, {
        content: embedMjml(mjml`<mj-text>secret</mj-text>`),
      });

      expect(() => toMjml((_: { holder: object }) => <Layout preview="p" />, { holder })).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('finds an embed inside the props of an element the frame drops', () => {
      const Wrapper = ({ children }: { children?: ReactNode }) => <>{children}</>;

      expect(() => toMjml(Drop, { children: <Wrapper>{embedMjml(mjml`<mj-text>secret</mj-text>`)}</Wrapper> })).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('finds the embeds of an array, each of them', () => {
      expect(() =>
        toMjml(Drop, { children: [embedMjml(mjml`<mj-text>a</mj-text>`), embedMjml(mjml`<mj-text>b</mj-text>`)] }),
      ).toThrow(/did not render the body of an embedMjml/);
    });

    it('finds an embed in the element given as the view', () => {
      expect(() => toMjml(<Drop>{embedMjml(mjml`<mj-text>secret</mj-text>`)}</Drop>)).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('registers an embed made after a nested toMjml with the outer call', () => {
      const View = () => {
        toMjml(embedMjml(mjml`<mj-text>inner</mj-text>`));
        embedMjml(mjml`<mj-text>dropped</mj-text>`);

        return <Layout preview="p" />;
      };

      expect(() => toMjml(View, {})).toThrow(/did not render the body of an embedMjml/);
    });

    it('refuses a frame that hands its children to an inner toMjml and drops the result', () => {
      const Frame = ({ children }: { children?: ReactNode }) => {
        toMjml(Layout, { preview: 'inner', children });

        return <Layout preview="p" />;
      };

      expect(() => toMjml(Frame, { children: embedMjml(mjml`<mj-text>secret</mj-text>`) })).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('refuses a frame that hands its children to an inner toMjml inside a try/catch', () => {
      const Frame = ({ children }: { children?: ReactNode }) => {
        try {
          toMjml(Layout, { preview: 'inner', children });
        } catch {
          // the frame goes on without the body
        }

        return <Layout preview="p" />;
      };

      expect(() => toMjml(Frame, { children: embedMjml(mjml`<mj-text>secret</mj-text>`) })).toThrow(
        /did not render the body of an embedMjml/,
      );
    });

    it('finishes with a cyclic prop beside the embed and still places the body', () => {
      const cyclic: Record<string, unknown> = {};

      cyclic.self = cyclic;
      const Frame = ({ children }: { children?: ReactNode; cyclic: object }) => <Layout preview="p">{children}</Layout>;
      const out = String(toMjml(Frame, { cyclic, children: embedMjml(mjml`<mj-text>placed</mj-text>`) }));

      expect(out.match(/placed/g)).toHaveLength(1);
    });

    it('keeps the embed a view made and did not hand to the inner toMjml', () => {
      const View = () => {
        const handed = embedMjml(mjml`<mj-text>handed</mj-text>`);

        embedMjml(mjml`<mj-text>dropped</mj-text>`);
        toMjml(Layout, { preview: 'inner', children: handed });

        return <Layout preview="p" />;
      };

      expect(() => toMjml(View, {})).toThrow(/did not render the body of an embedMjml/);
    });

    it('lets a view call toMjml with an embed of its own without the outer call refusing', () => {
      const View = () => {
        const inner = toMjml(Layout, { preview: 'inner', children: embedMjml(mjml`<mj-text>nested</mj-text>`) });

        return <>{embedMjml(inner)}</>;
      };
      const out = String(toMjml(View, {}));

      expect(out.match(/nested/g)).toHaveLength(1);
    });
  });
});
