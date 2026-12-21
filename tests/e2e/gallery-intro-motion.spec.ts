import { expect, test, type Locator } from '@playwright/test'

import { mockOptimizedImages } from './image-fixtures'

test.describe('gallery introduction motion', () => {
  test('reloading the scenarios gallery keeps moving left through its initial layout correction', async ({
    page
  }) => {
    const targetURL = process.env.GALLERY_MOTION_URL ?? '/scenarios'

    if (targetURL.startsWith('/')) await mockOptimizedImages(page)
    await page.clock.install()
    await page.goto(targetURL)

    const introduction = page.locator('[data-gallery-intro]')

    await expect(introduction).toHaveAttribute('data-state', 'visible')
    await page.locator('[data-gallery-intro-dismiss]').click()
    await expect(introduction).toHaveAttribute('data-state', 'dismissed')
    // The intro coast settles about a second after it starts, and a busy main
    // thread can spend that on protocol round trips alone. Keep the clock
    // paused through the reload so the new page advances only when the test
    // steps it. The target stays ahead of a slow round trip; the jump only
    // fast-forwards the page being replaced.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
    await page.reload({ waitUntil: 'commit' })

    const gallery = page.locator('[data-spatial-gallery="browse"]')
    const canvas = gallery.locator('canvas')

    await expect(introduction).toHaveAttribute('data-state', 'dismissed', {
      timeout: 15_000
    })

    // Mounting the canvas needs page timers, so step one frame per probe: the
    // coast can advance at most a frame before the test observes it. The read
    // must not wait for the canvas, which cannot appear between steps.
    await expect
      .poll(
        async () => {
          await page.clock.runFor(16)

          return canvas.evaluateAll(
            ([element]) =>
              element?.getAttribute('data-gallery-intro-motion') ?? null
          )
        },
        { intervals: [0], timeout: 15_000 }
      )
      .toBe('running')

    await expect(canvas).toBeVisible()
    // Coast for a few frames so the render loop has measured the current
    // viewport and the layout correction below lands mid-motion.
    await page.clock.runFor(100)
    await expect(canvas).toHaveAttribute('data-gallery-intro-motion', 'running')

    const viewport = page.viewportSize()
    const canvasWidth = await canvas.getAttribute('width')

    const previousLayoutCorrectionCount = Number(
      (await canvas.getAttribute('data-gallery-auto-motion-layout-count')) ?? 0
    )

    if (!viewport || !canvasWidth) {
      throw new Error('Expected a measured gallery viewport')
    }

    await page.setViewportSize({
      height: viewport.height,
      width: viewport.width - 1
    })

    await expect.poll(() => canvas.getAttribute('width')).not.toBe(canvasWidth)
    await page.clock.runFor(32)

    await expect
      .poll(async () =>
        Number(
          (await canvas.getAttribute(
            'data-gallery-auto-motion-layout-count'
          )) ?? 0
        )
      )
      .toBeGreaterThan(previousLayoutCorrectionCount)

    await expect(canvas).toHaveAttribute(
      'data-gallery-auto-motion-layout-direction',
      'left'
    )
  })

  test('dismissing the introduction launches an inertia burst', async ({
    page
  }) => {
    await mockOptimizedImages(page)
    await page.clock.install()
    await page.goto('/')

    const gallery = page.locator('[data-spatial-gallery="browse"]')
    const canvas = gallery.locator('canvas')

    await expect(canvas).toHaveAttribute(
      'data-gallery-inertia-burst',
      'pending',
      { timeout: 15_000 }
    )

    await expect(canvas).toHaveAttribute('data-gallery-position-x', /-?\d/)
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
    const before = await readPosition(canvas)

    await page.locator('[data-gallery-intro-dismiss]').click()

    await expect(page.locator('[data-gallery-intro]')).toHaveAttribute(
      'data-state',
      'dismissed'
    )

    await expect(gallery).toHaveAttribute(
      'data-gallery-inertia-burst-requested',
      'true'
    )

    await expect(canvas).toHaveAttribute(
      'data-gallery-inertia-burst',
      /^(launched|settled)$/
    )

    await page.clock.runFor(64)
    const first = await readPosition(canvas)
    expect(first).toBeLessThan(before)
    await page.clock.runFor(128)
    expect(await readPosition(canvas)).toBeLessThan(first)

    // Batch virtual frames to keep slow software-GPU runs from spending the
    // wall-time budget on attribute round trips before the burst can settle.
    // Probe without locator waiting: each iteration advances the paused clock.
    await expect
      .poll(
        async () => {
          await page.clock.runFor(256)

          return canvas.evaluateAll(
            ([element]) =>
              element?.getAttribute('data-gallery-inertia-burst') ?? null
          )
        },
        { intervals: [0], timeout: 15_000 }
      )
      .toBe('settled')

    const settled = await readPosition(canvas)
    await page.clock.runFor(500)
    expect(await readPosition(canvas)).toBe(settled)
  })

  test('reduced motion dismisses without positional movement', async ({
    page
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await mockOptimizedImages(page)
    await page.clock.install()
    await page.goto('/')

    const canvas = page.locator('[data-spatial-gallery="browse"] canvas')

    await expect(canvas).toHaveAttribute(
      'data-gallery-inertia-burst',
      'pending',
      { timeout: 15_000 }
    )

    await expect(canvas).toHaveAttribute('data-gallery-position-x', /-?\d/)
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 5_000))
    const before = await readPosition(canvas)
    await page.locator('[data-gallery-intro-dismiss]').click()

    await expect(canvas).toHaveAttribute(
      'data-gallery-inertia-burst',
      'skipped'
    )

    await page.clock.runFor(500)
    expect(await readPosition(canvas)).toBe(before)
  })

  test.describe('phone viewport', () => {
    test.use({ hasTouch: true, viewport: { height: 844, width: 390 } })

    test('keeps the homepage gallery paintable after the introduction closes', async ({
      page
    }) => {
      await mockOptimizedImages(page)
      await page.goto('/')

      const introduction = page.locator('[data-gallery-intro]')
      await expect(introduction).toHaveAttribute('data-state', 'visible')
      await page.locator('[data-gallery-intro-dismiss]').click()
      await expect(introduction).toHaveAttribute('data-state', 'dismissed')

      const gallery = page.locator('[data-spatial-gallery="browse"]')
      const canvas = gallery.locator('canvas')

      await expect(gallery).toBeVisible()

      await expect
        .poll(async () => (await canvas.boundingBox())?.height ?? 0)
        .toBeGreaterThan(0)

      await expect
        .poll(async () =>
          Number(await canvas.getAttribute('data-gallery-bound-textures'))
        )
        .toBeGreaterThan(0)
    })
  })
})

async function readPosition(canvas: Locator) {
  const value = await canvas.getAttribute('data-gallery-position-x')
  expect(value).not.toBeNull()
  const position = Number(value)
  expect(Number.isFinite(position)).toBe(true)
  return position
}
