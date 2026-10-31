-- Origin transfer log: one narrow row per compute request, 60-day window.
-- Health polls are rolled up by hour so a 30s client poll cannot fill the table.

CREATE TABLE IF NOT EXISTS public.origin_request_logs (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  source TEXT NOT NULL CHECK (source IN ('web', 'api')),
  route TEXT NOT NULL CHECK (char_length(route) BETWEEN 1 AND 160),
  method TEXT NOT NULL CHECK (char_length(method) BETWEEN 1 AND 12),
  status SMALLINT NOT NULL,
  bytes_in INTEGER NOT NULL DEFAULT 0 CHECK (bytes_in >= 0),
  bytes_out INTEGER NOT NULL DEFAULT 0 CHECK (bytes_out >= 0),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  op TEXT CHECK (op IS NULL OR char_length(op) <= 64),
  actor TEXT NOT NULL CHECK (actor IN ('human', 'googlebot', 'bingbot', 'seo_bot', 'ai_bot', 'other_bot', 'unknown')),
  client_hash TEXT CHECK (client_hash IS NULL OR char_length(client_hash) <= 32),
  detail TEXT CHECK (detail IS NULL OR char_length(detail) <= 120)
);

COMMENT ON TABLE public.origin_request_logs IS
  'Requesturi care au ajuns în funcții (nu CDN HIT). Fereastră 60 zile. Fără body, IP sau User-Agent.';

CREATE INDEX IF NOT EXISTS idx_origin_request_logs_created_at
  ON public.origin_request_logs (created_at);

CREATE INDEX IF NOT EXISTS idx_origin_request_logs_route_created_at
  ON public.origin_request_logs (source, route, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_origin_request_logs_actor_created_at
  ON public.origin_request_logs (actor, created_at DESC);

CREATE TABLE IF NOT EXISTS public.origin_health_rollups (
  hour TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('web', 'api')),
  route TEXT NOT NULL CHECK (char_length(route) BETWEEN 1 AND 160),
  actor TEXT NOT NULL CHECK (actor IN ('human', 'googlebot', 'bingbot', 'seo_bot', 'ai_bot', 'other_bot', 'unknown')),
  status SMALLINT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0 CHECK (requests >= 0),
  bytes_in BIGINT NOT NULL DEFAULT 0 CHECK (bytes_in >= 0),
  bytes_out BIGINT NOT NULL DEFAULT 0 CHECK (bytes_out >= 0),
  PRIMARY KEY (hour, source, route, actor, status)
);

COMMENT ON TABLE public.origin_health_rollups IS
  'Rollup orar pentru /health/ready. Aceeași fereastră de 60 de zile.';

ALTER TABLE public.origin_request_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.origin_health_rollups ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.origin_request_logs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.origin_health_rollups FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.origin_request_logs TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.origin_health_rollups TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.origin_request_logs_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.log_origin_request(
  p_source text,
  p_route text,
  p_method text,
  p_status integer,
  p_bytes_in integer,
  p_bytes_out integer,
  p_duration_ms integer,
  p_op text,
  p_actor text,
  p_client_hash text,
  p_detail text,
  p_rollup boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor text;
  v_route text;
  v_hour timestamptz;
BEGIN
  v_actor := CASE
    WHEN p_actor IN ('human', 'googlebot', 'bingbot', 'seo_bot', 'ai_bot', 'other_bot', 'unknown') THEN p_actor
    ELSE 'unknown'
  END;
  v_route := left(coalesce(nullif(btrim(p_route), ''), '/'), 160);

  IF p_source NOT IN ('web', 'api') THEN
    p_source := 'web';
  END IF;

  IF coalesce(p_rollup, false) THEN
    v_hour := date_trunc('hour', now());
    INSERT INTO public.origin_health_rollups AS h (
      hour, source, route, actor, status, requests, bytes_in, bytes_out
    ) VALUES (
      v_hour,
      p_source,
      v_route,
      v_actor,
      coalesce(p_status, 0)::smallint,
      1,
      GREATEST(coalesce(p_bytes_in, 0), 0),
      GREATEST(coalesce(p_bytes_out, 0), 0)
    )
    ON CONFLICT (hour, source, route, actor, status) DO UPDATE
      SET requests = h.requests + 1,
          bytes_in = h.bytes_in + GREATEST(coalesce(p_bytes_in, 0), 0),
          bytes_out = h.bytes_out + GREATEST(coalesce(p_bytes_out, 0), 0);
    RETURN;
  END IF;

  INSERT INTO public.origin_request_logs (
    source, route, method, status, bytes_in, bytes_out, duration_ms, op, actor, client_hash, detail
  ) VALUES (
    p_source,
    v_route,
    left(coalesce(nullif(btrim(p_method), ''), 'GET'), 12),
    coalesce(p_status, 0)::smallint,
    LEAST(GREATEST(coalesce(p_bytes_in, 0), 0), 2147483647),
    LEAST(GREATEST(coalesce(p_bytes_out, 0), 0), 2147483647),
    LEAST(GREATEST(coalesce(p_duration_ms, 0), 0), 2147483647),
    left(nullif(btrim(p_op), ''), 64),
    v_actor,
    left(nullif(btrim(p_client_hash), ''), 32),
    left(nullif(btrim(p_detail), ''), 120)
  );
END;
$$;

COMMENT ON FUNCTION public.log_origin_request IS
  'Inserează un rând de origine sau incrementează rollup-ul orar de health. Doar service_role.';

REVOKE ALL ON FUNCTION public.log_origin_request(
  text, text, text, integer, integer, integer, integer, text, text, text, text, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_origin_request(
  text, text, text, integer, integer, integer, integer, text, text, text, text, boolean
) TO service_role;

CREATE OR REPLACE VIEW public.origin_bytes_by_route
WITH (security_invoker = true) AS
SELECT source, route, date_trunc('day', created_at) AS day,
       count(*)::bigint AS requests,
       coalesce(sum(bytes_out), 0)::bigint AS bytes_out,
       coalesce(sum(bytes_in), 0)::bigint AS bytes_in
FROM public.origin_request_logs
GROUP BY source, route, date_trunc('day', created_at)
UNION ALL
SELECT source, route, date_trunc('day', hour) AS day,
       sum(requests)::bigint AS requests,
       sum(bytes_out)::bigint AS bytes_out,
       sum(bytes_in)::bigint AS bytes_in
FROM public.origin_health_rollups
GROUP BY source, route, date_trunc('day', hour);

CREATE OR REPLACE VIEW public.origin_bytes_by_actor
WITH (security_invoker = true) AS
SELECT source, actor, date_trunc('day', created_at) AS day,
       count(*)::bigint AS requests,
       coalesce(sum(bytes_out), 0)::bigint AS bytes_out
FROM public.origin_request_logs
GROUP BY source, actor, date_trunc('day', created_at)
UNION ALL
SELECT source, actor, date_trunc('day', hour) AS day,
       sum(requests)::bigint AS requests,
       sum(bytes_out)::bigint AS bytes_out
FROM public.origin_health_rollups
GROUP BY source, actor, date_trunc('day', hour);

CREATE OR REPLACE VIEW public.origin_daily
WITH (security_invoker = true) AS
SELECT day, source,
       sum(requests)::bigint AS requests,
       sum(bytes_out)::bigint AS bytes_out,
       sum(clients)::bigint AS clients
FROM (
  SELECT date_trunc('day', created_at) AS day,
         source,
         count(*)::bigint AS requests,
         coalesce(sum(bytes_out), 0)::bigint AS bytes_out,
         count(DISTINCT client_hash)::bigint AS clients
  FROM public.origin_request_logs
  GROUP BY 1, 2
  UNION ALL
  SELECT date_trunc('day', hour) AS day,
         source,
         sum(requests)::bigint AS requests,
         sum(bytes_out)::bigint AS bytes_out,
         0::bigint AS clients
  FROM public.origin_health_rollups
  GROUP BY 1, 2
) daily
GROUP BY day, source;

COMMENT ON VIEW public.origin_bytes_by_route IS
  'Bytes și invocări pe rută și zi, inclusiv rollup-ul de health. Tabelul ține doar 60 de zile.';
COMMENT ON VIEW public.origin_bytes_by_actor IS
  'Bytes pe tip de client și zi. Tabelul ține doar 60 de zile.';
COMMENT ON VIEW public.origin_daily IS
  'Serie zilnică de bytes, invocări și clienți distincți. Tabelul ține doar 60 de zile.';

REVOKE ALL ON public.origin_bytes_by_route FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.origin_bytes_by_actor FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.origin_daily FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.origin_bytes_by_route TO service_role;
GRANT SELECT ON public.origin_bytes_by_actor TO service_role;
GRANT SELECT ON public.origin_daily TO service_role;

CREATE OR REPLACE FUNCTION public.cleanup_origin_request_logs()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  deleted integer;
BEGIN
  LOOP
    DELETE FROM public.origin_request_logs
    WHERE id IN (
      SELECT id
      FROM public.origin_request_logs
      WHERE created_at < now() - interval '60 days'
      ORDER BY created_at
      LIMIT 5000
    );
    GET DIAGNOSTICS deleted = ROW_COUNT;
    EXIT WHEN deleted = 0;
  END LOOP;

  DELETE FROM public.origin_health_rollups
  WHERE hour < now() - interval '60 days';
END;
$$;

COMMENT ON FUNCTION public.cleanup_origin_request_logs() IS
  'Șterge în loturi rândurile de origine mai vechi de 60 de zile și rollup-urile de health din afara ferestrei.';

REVOKE ALL ON FUNCTION public.cleanup_origin_request_logs() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'cleanup-origin-request-logs') THEN
    PERFORM cron.unschedule('cleanup-origin-request-logs');
  END IF;

  PERFORM cron.schedule(
    'cleanup-origin-request-logs',
    '30 3 * * *',
    'SELECT public.cleanup_origin_request_logs();'
  );
END $$;
