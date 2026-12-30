import type { Artifact, MetaResolver, RequestContext } from './artifact'
import { imageEncodings, type ImageEncoding } from './image'
import { imageUrl, renderHtml } from './metadata'
import { RendererError, type RendererPool } from './renderer/RendererPool'

export function startServer(artifact: Artifact, resolver: MetaResolver, pool: RendererPool, timeoutMs: number, isReady: () => boolean) {
  const publicOrigin = new URL(Bun.env.PUBLIC_ORIGIN ?? 'https://wotstat.info').origin
  const { version } = artifact

  return Bun.serve({
    hostname: Bun.env.HOST ?? '127.0.0.1',
    port: Number(Bun.env.PORT ?? 3000),
    idleTimeout: Math.ceil(timeoutMs / 1000) + 5,
    routes: {
      '/health': { GET: () => health(200) },
      '/ready': { GET: () => health(isReady() && pool.ready ? 200 : 503) },
      [imageEncodings.png.path]: { GET: request => image(request, 'png') },
      [imageEncodings.jpeg.path]: { GET: request => image(request, 'jpeg') },
      '/*': { GET: html },
    },
    fetch: () => {
      const response = failure('Method not allowed', 405)
      response.headers.set('Allow', 'GET, HEAD')
      return response
    },
    error: error => {
      console.error('Meta request failed:', error)
      return failure('Internal server error', 500)
    },
  })

  function health(status: number) {
    return Response.json({ version, deploymentId: Bun.env.DEPLOYMENT_ID, rendererReady: pool.ready }, {
      status,
      headers: { 'Cache-Control': 'no-store' },
    })
  }

  async function html(request: Request) {
    const context = createRequestContext(request)
    const url = new URL(request.url)
    const page = pageUrl(url.pathname + url.search, publicOrigin)
    if (!page) return failure('Invalid page URL', 400)

    const meta = await resolver.resolveMeta(page, context)
    return new Response(request.method === 'HEAD' ? null : renderHtml(artifact, page, meta, requestImageOrigin(context)), {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': `public, max-age=${Math.min(300, Math.max(0, meta.cache.htmlSeconds))}`,
        // С canonical в HTML Telegram может показать общую таблицу вместо сравнения.
        ...(meta.canonical && { Link: `<${meta.canonical}>; rel="canonical"` }),
        Vary: 'X-Forwarded-Host',
      },
    })
  }

  async function image(request: Request, encoding: ImageEncoding) {
    const context = createRequestContext(request)
    const params = parseUrl(request.url).searchParams
    const raw = params.get('url')
    const format = params.get('format') ?? 'og'
    if (!raw || (format !== 'og' && format !== 'twitter')) return failure('Invalid image parameters', 400)

    const page = pageUrl(raw, publicOrigin)
    if (!page) return failure('Invalid page URL', 400)

    const requestedVersion = params.get('v')
    if (requestedVersion && requestedVersion !== version) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: imageUrl(page, format, encoding, version, requestImageOrigin(context), params.get('r') ?? undefined),
          'Cache-Control': 'no-store'
        },
      })
    }

    const meta = await resolver.resolveMeta(page, context)
    if (!meta.hasImage) return failure('No image for this page', 404)
    const headers = {
      'Content-Type': imageEncodings[encoding].contentType,
      'Cache-Control': `public, max-age=${meta.cache.imageSeconds}`,
    }
    if (request.method === 'HEAD') return new Response(null, { headers })

    try {
      return new Response(await pool.render({ url: page.href, format, encoding, meta, request: context }), { headers })
    } catch (error) {
      console.error('Meta image rendering failed:', error)
      const status = error instanceof RendererError ? error.status : 502
      return failure('Image rendering is temporarily unavailable', status)
    }
  }
}

function createRequestContext(request: Request): RequestContext {
  const url = new URL(request.url)
  const host = request.headers.get('x-forwarded-host') ?? url.host
  const forwardedProto = request.headers.get('x-forwarded-proto')
  const protocol = forwardedProto === 'http' || forwardedProto === 'https' ? `${forwardedProto}:` : url.protocol
  return { url: new URL(`${protocol}//${host}${url.pathname}${url.search}`).href }
}

function requestImageOrigin(request: RequestContext): string {
  const origin = new URL(Bun.env.IMAGE_ORIGIN ?? 'https://og.wotstat.info')
  const host = new URL(request.url).host
  if (/^(?:[a-z0-9-]+\.)*mtstat\.info(?::\d+)?$/i.test(host)) {
    origin.hostname = 'og.mtstat.info'
    return origin.origin
  }
  if (/^ru\.(?:[a-z0-9-]+\.)*wotstat\.info(?::\d+)?$/i.test(host) && !origin.hostname.startsWith('ru.')) {
    origin.hostname = `ru.${origin.hostname}`
  }
  return origin.origin
}

function failure(message: string, status: number): Response {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function parseUrl(value: string, base?: string): URL {
  const url = new URL(value, base)
  // Обход бага Telegram WebpageBot: URL из превью может содержать буквальное &amp;.
  url.search = url.search.replaceAll('&amp;', '&')
  return url
}

function pageUrl(value: string, publicOrigin: string): URL | null {
  if (value.length > 8192) return null
  try {
    const page = parseUrl(value, publicOrigin)
    if (page.origin !== publicOrigin || page.username || page.password) return null
    page.hash = ''
    return page
  } catch {
    return null
  }
}
