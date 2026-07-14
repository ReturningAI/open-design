// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const registryMocks = vi.hoisted(() => ({
  fetchProjectFileText: vi.fn(),
}));

vi.mock('../../src/providers/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/providers/registry')>();
  return { ...actual, fetchProjectFileText: registryMocks.fetchProjectFileText };
});

import { parseDesignMd } from '../../src/runtime/design-md-parse';
import { parsedToKit, useDesignKit } from '../../src/runtime/design-kit';

afterEach(() => {
  vi.clearAllMocks();
});

describe('parsedToKit package static assets', () => {
  it('falls back to declared components and omits missing artifacts when packaged system files are absent', () => {
    const kit = parsedToKit(parseDesignMd('# Tom Modern Design'), {
      designSystemId: 'tom-modern',
      editable: false,
      packageInfo: {
        availableFiles: [
          'DESIGN.md',
          'tokens.css',
          'components.html',
        ],
        manifest: {
          schemaVersion: 'od-design-system-project/v1',
          id: 'tom-modern',
          name: 'Tom Modern Design',
          category: 'Starter',
          files: {
            design: 'DESIGN.md',
            tokens: 'tokens.css',
            components: 'components.html',
          },
        },
      },
    });

    expect(kit.system).toMatchObject({
      kitUrl: '/api/design-systems/tom-modern/static?path=components.html',
      kitLabel: 'components.html',
    });
    expect(kit.system?.kitDarkUrl).toBeUndefined();
    expect(kit.assets).toBeUndefined();
  });

  it('keeps generated system kit and artifact URLs when the package includes them', () => {
    const kit = parsedToKit(parseDesignMd('# Bento'), {
      designSystemId: 'bento',
      editable: false,
      packageInfo: {
        availableFiles: [
          'system/kit.html',
          'system/kit.dark.html',
          'system/artifacts/landing.html',
        ],
        manifest: {
          schemaVersion: 'od-design-system-project/v1',
          id: 'bento',
          name: 'Bento',
          category: 'Layout',
          files: {
            design: 'DESIGN.md',
            tokens: 'tokens.css',
            components: 'components.html',
          },
        },
      },
    });

    expect(kit.system).toMatchObject({
      kitUrl: '/api/design-systems/bento/static?path=system%2Fkit.html',
      kitDarkUrl: '/api/design-systems/bento/static?path=system%2Fkit.dark.html',
      kitLabel: 'system/kit.html',
    });
    expect(kit.assets).toEqual([
      {
        kind: 'landing',
        label: 'Landing page',
        url: '/api/design-systems/bento/static?path=system%2Fartifacts%2Flanding.html',
      },
    ]);
  });

  it('renders declared package assets for an editable system without hard-coded file names', () => {
    const kit = parsedToKit(parseDesignMd('# ReturningAI\n\n## Color\n- **Accent:** `#63fe13`'), {
      designSystemId: 'user:returning-ai',
      projectId: 'ds-returning-ai',
      editable: true,
      packageInfo: {
        availableFiles: [
          'DESIGN.md',
          'colors_and_type.css',
          'assets/logo.svg',
          'index.html',
          'ui_kits/app/index.html',
          'preview/components-buttons.html',
        ],
        manifest: {
          schemaVersion: 'od-design-system-project/v1',
          id: 'returning-ai',
          name: 'ReturningAI',
          category: 'Fintech',
          files: {
            design: 'DESIGN.md',
            tokens: 'colors_and_type.css',
            components: 'ui_kits/app/index.html',
            logo: 'assets/logo.svg',
            index: 'index.html',
          },
          preview: {
            dir: 'preview',
            pages: [{ path: 'preview/components-buttons.html', role: 'components', title: 'Buttons' }],
          },
        },
      },
    });

    expect(kit.logoSrc).toBe('/api/design-systems/user%3Areturning-ai/static?path=assets%2Flogo.svg');
    expect(kit.fontManifestPath).toBeNull();
    expect(kit.system).toEqual({
      kitUrl: '/api/design-systems/user%3Areturning-ai/static?path=ui_kits%2Fapp%2Findex.html',
      tokensUrl: '/api/design-systems/user%3Areturning-ai/static?path=colors_and_type.css',
      indexUrl: '/api/design-systems/user%3Areturning-ai/static?path=index.html',
      kitLabel: 'ui_kits/app/index.html',
    });
    expect(kit.assets).toEqual([{
      kind: 'components',
      label: 'Buttons',
      url: '/api/design-systems/user%3Areturning-ai/static?path=preview%2Fcomponents-buttons.html',
    }]);
  });

  it('does not request brand.json when a package manifest declares no Brand artifact', async () => {
    registryMocks.fetchProjectFileText.mockResolvedValue('# ReturningAI');
    const packageInfo = {
      manifest: {
        schemaVersion: 'od-design-system-project/v1',
        id: 'returning-ai',
        name: 'ReturningAI',
        category: 'Fintech',
        files: { design: 'DESIGN.md', tokens: 'colors_and_type.css' },
      },
    };

    const { result } = renderHook(() => useDesignKit({
      designSystemId: 'user:returning-ai',
      title: 'ReturningAI',
      projectId: 'ds-returning-ai',
      editable: true,
      packageInfo,
    }));

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(registryMocks.fetchProjectFileText).toHaveBeenCalledTimes(1);
    expect(registryMocks.fetchProjectFileText).toHaveBeenCalledWith(
      'ds-returning-ai',
      'DESIGN.md',
      expect.any(Object),
    );
  });
});
