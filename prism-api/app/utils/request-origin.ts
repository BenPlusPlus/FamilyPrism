// serve() builds request.url from the socket. Auth redirects and Better Auth
// need the configured public origin instead, including when the process is
// reached through another host or behind TLS termination.
export function requestWithPublicOrigin(request: Request, origin: URL) {
  let url = new URL(request.url)
  if (url.origin === origin.origin) {
    return request
  }

  // Assign hostname and port separately. Setting `host` leaves an explicit
  // listen port in place when the public origin uses a default port.
  url.protocol = origin.protocol
  url.hostname = origin.hostname
  url.port = origin.port
  return new Request(url, request)
}
