-- =====================================================
-- MIGRAȚIE 098: Proiecții listă pentru stiri (reducere egress)
-- Returnează content preview (fără body/tables/ner) pe căi de listă/search.
-- getStireById / detaliu rămâne pe public.stiri cu content complet.
-- =====================================================

CREATE OR REPLACE FUNCTION public.stiri_content_preview(c jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN c IS NULL OR jsonb_typeof(c) <> 'object' THEN '{}'::jsonb
    ELSE jsonb_strip_nulls(jsonb_build_object(
      'summary', NULLIF(
        left(
          trim(both FROM regexp_replace(
            regexp_replace(
              coalesce(c->>'summary', c->>'text', c->>'body', ''),
              '<[^>]+>', ' ', 'g'
            ),
            '\s+', ' ', 'g'
          )),
          900
        ),
        ''
      ),
      'act', c->'act',
      'actName', c->'actName',
      'partea', c->'partea',
      'monitorulOficial', c->'monitorulOficial',
      'moNumberDate', c->'moNumberDate',
      'sourceUrl', c->'sourceUrl',
      'url', c->'url',
      'lucide_icon', c->'lucide_icon',
      'lucideIcon', c->'lucideIcon',
      'category', c->'category',
      'keywords', c->'keywords'
    ))
  END;
$$;

COMMENT ON FUNCTION public.stiri_content_preview(jsonb) IS
  'Subset content pentru listă/search: summary truncat + metadate UI, fără body/tables/ner.';

CREATE OR REPLACE FUNCTION public.stiri_list_json(
  p_id bigint,
  p_title text,
  p_publication_date date,
  p_created_at timestamptz,
  p_filename text,
  p_view_count bigint,
  p_predicted_views bigint,
  p_content jsonb
)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT jsonb_build_object(
    'id', p_id,
    'title', p_title,
    'publication_date', p_publication_date,
    'created_at', p_created_at,
    'filename', p_filename,
    'view_count', COALESCE(p_view_count, 0),
    'predicted_views', p_predicted_views,
    'content', public.stiri_content_preview(p_content)
  );
$$;

COMMENT ON FUNCTION public.stiri_list_json(bigint, text, date, timestamptz, text, bigint, bigint, jsonb) IS
  'Rând stiri serializat pentru răspunsuri listă (fără topics/entities/body).';

-- View pentru select-uri PostgREST pe listă (security_invoker = RLS pe stiri)
CREATE OR REPLACE VIEW public.stiri_list
WITH (security_invoker = true) AS
SELECT
  s.id,
  s.title,
  s.publication_date,
  s.created_at,
  s.filename,
  s.view_count,
  s.predicted_views,
  public.stiri_content_preview(s.content) AS content
FROM public.stiri s;

GRANT SELECT ON public.stiri_list TO anon, authenticated, service_role;

COMMENT ON VIEW public.stiri_list IS
  'Proiecție listă stiri cu content preview — folosit de API pentru feed/listă.';

-- -----------------------------------------------------
-- get_most_read_stiri: content preview + filtru publication_date pe perioade
-- -----------------------------------------------------
DROP FUNCTION IF EXISTS public.get_most_read_stiri(TEXT, INT);

CREATE OR REPLACE FUNCTION public.get_most_read_stiri(
  p_period TEXT DEFAULT NULL,
  p_limit INT DEFAULT 10
) RETURNS TABLE(
  id BIGINT,
  title TEXT,
  publication_date DATE,
  content JSONB,
  created_at TIMESTAMPTZ,
  filename TEXT,
  view_count BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_period IS NULL OR p_period = '' OR lower(p_period) IN ('all', 'total') THEN
    RETURN QUERY
    SELECT s.id, s.title, s.publication_date,
           public.stiri_content_preview(s.content),
           s.created_at, s.filename, COALESCE(s.view_count, 0)
    FROM public.stiri s
    ORDER BY COALESCE(s.view_count, 0) DESC, s.id DESC
    LIMIT p_limit;

  ELSIF lower(p_period) IN ('24h', '1d', 'day') THEN
    RETURN QUERY
    SELECT s.id, s.title, s.publication_date,
           public.stiri_content_preview(s.content),
           s.created_at, s.filename,
           COALESCE(COUNT(nv.id), 0)
    FROM public.stiri s
    LEFT JOIN public.news_views nv
      ON nv.news_id = s.id AND nv.viewed_at >= NOW() - INTERVAL '24 hours'
    WHERE s.publication_date >= CURRENT_DATE - INTERVAL '1 day'
    GROUP BY s.id
    ORDER BY COALESCE(COUNT(nv.id), 0) DESC, s.id DESC
    LIMIT p_limit;

  ELSIF lower(p_period) IN ('7d', '1w', 'week') THEN
    RETURN QUERY
    SELECT s.id, s.title, s.publication_date,
           public.stiri_content_preview(s.content),
           s.created_at, s.filename,
           COALESCE(COUNT(nv.id), 0)
    FROM public.stiri s
    LEFT JOIN public.news_views nv
      ON nv.news_id = s.id AND nv.viewed_at >= NOW() - INTERVAL '7 days'
    WHERE s.publication_date >= CURRENT_DATE - INTERVAL '7 days'
    GROUP BY s.id
    ORDER BY COALESCE(COUNT(nv.id), 0) DESC, s.id DESC
    LIMIT p_limit;

  ELSIF lower(p_period) IN ('30d', '30days', '1m', 'month') THEN
    RETURN QUERY
    SELECT s.id, s.title, s.publication_date,
           public.stiri_content_preview(s.content),
           s.created_at, s.filename,
           COALESCE(COUNT(nv.id), 0)
    FROM public.stiri s
    LEFT JOIN public.news_views nv
      ON nv.news_id = s.id AND nv.viewed_at >= NOW() - INTERVAL '30 days'
    WHERE s.publication_date >= CURRENT_DATE - INTERVAL '30 days'
    GROUP BY s.id
    ORDER BY COALESCE(COUNT(nv.id), 0) DESC, s.id DESC
    LIMIT p_limit;

  ELSE
    RETURN QUERY
    SELECT s.id, s.title, s.publication_date,
           public.stiri_content_preview(s.content),
           s.created_at, s.filename, COALESCE(s.view_count, 0)
    FROM public.stiri s
    ORDER BY COALESCE(s.view_count, 0) DESC, s.id DESC
    LIMIT p_limit;
  END IF;
END;
$$;

COMMENT ON FUNCTION public.get_most_read_stiri(TEXT, INT) IS
  'Cele mai citite știri (content preview). Filtrează views + publication_date pe perioadă.';

-- -----------------------------------------------------
-- stiri_search: items ca list projection
-- -----------------------------------------------------
CREATE OR REPLACE FUNCTION public.stiri_search(
  p_query text,
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0,
  p_order_by text DEFAULT 'publication_date',
  p_order_dir text DEFAULT 'desc'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_by TEXT := LOWER(COALESCE(p_order_by, 'publication_date'));
  v_order_dir TEXT := LOWER(COALESCE(p_order_dir, 'desc'));
  v_sql TEXT;
  v_result JSONB;
BEGIN
  IF v_order_by NOT IN ('publication_date', 'created_at', 'title', 'id') THEN
    v_order_by := 'publication_date';
  END IF;
  IF v_order_dir NOT IN ('asc', 'desc') THEN
    v_order_dir := 'desc';
  END IF;

  v_sql := format($f$
    WITH filtered AS (
      SELECT s.id
      FROM public.stiri s
      WHERE (
        to_tsvector(
          'simple',
          public.immutable_unaccent(lower(
            regexp_replace(
              regexp_replace(
                coalesce(s.title, '') || ' ' || coalesce(s.content::text, ''),
                '<[^>]+>', ' ', 'g'
              ),
              '["{}:\\[\\],]', ' ', 'g'
            )
          ))
        ) @@ websearch_to_tsquery('simple', public.immutable_unaccent(lower(%L)))
      )
      OR (
        public.immutable_unaccent(lower(
          regexp_replace(
            regexp_replace(
              coalesce(s.title, '') || ' ' || coalesce(s.content::text, ''),
              '<[^>]+>', ' ', 'g'
            ),
            '["{}:\\[\\],]', ' ', 'g'
          )
        )) ILIKE '%%' || public.immutable_unaccent(lower(%L)) || '%%'
      )
    ),
    counted AS (
      SELECT COUNT(*)::BIGINT AS total_count FROM filtered
    ),
    paged AS (
      SELECT s.*
      FROM public.stiri s
      INNER JOIN filtered f ON f.id = s.id
      ORDER BY s.%I %s, s.id ASC
      LIMIT %s OFFSET %s
    )
    SELECT jsonb_build_object(
      'items', COALESCE(
        (SELECT jsonb_agg(public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) ORDER BY p.%I %s, p.id ASC) FROM paged p),
        '[]'::jsonb
      ),
      'total_count', (SELECT total_count FROM counted)
    )
  $f$, p_query, p_query, v_order_by, upper(v_order_dir), p_limit, p_offset, v_order_by, upper(v_order_dir));

  EXECUTE v_sql INTO v_result;
  RETURN v_result;
END;
$$;

-- -----------------------------------------------------
-- stiri_search_enhanced: items ca list projection
-- -----------------------------------------------------
CREATE OR REPLACE FUNCTION public.stiri_search_enhanced(
  p_query text DEFAULT NULL,
  p_keywords text[] DEFAULT NULL,
  p_date_from date DEFAULT NULL,
  p_date_to date DEFAULT NULL,
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0,
  p_order_by text DEFAULT 'publication_date',
  p_order_dir text DEFAULT 'desc'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_by TEXT := LOWER(COALESCE(p_order_by, 'publication_date'));
  v_order_dir TEXT := LOWER(COALESCE(p_order_dir, 'desc'));
  v_sql TEXT;
  v_result JSONB;
BEGIN
  IF v_order_by NOT IN ('publication_date', 'created_at', 'title', 'id', 'view_count') THEN
    v_order_by := 'publication_date';
  END IF;
  IF v_order_dir NOT IN ('asc', 'desc') THEN
    v_order_dir := 'desc';
  END IF;

  v_sql := format($f$
    WITH filtered AS (
      SELECT s.id
      FROM public.stiri s
      WHERE 1=1
        AND CASE
          WHEN %L IS NOT NULL AND trim(%L) != '' THEN (
            (
              to_tsvector(
                'simple',
                public.immutable_unaccent(lower(
                  regexp_replace(
                    regexp_replace(
                      coalesce(s.title, '') || ' ' || coalesce(s.content::text, ''),
                      '<[^>]+>', ' ', 'g'
                    ),
                    '["{}:\\[\\],]', ' ', 'g'
                  )
                ))
              ) @@ websearch_to_tsquery('simple', public.immutable_unaccent(lower(%L)))
            )
            OR (
              public.immutable_unaccent(lower(
                regexp_replace(
                  regexp_replace(
                    coalesce(s.title, '') || ' ' || coalesce(s.content::text, ''),
                    '<[^>]+>', ' ', 'g'
                  ),
                  '["{}:\\[\\],]', ' ', 'g'
                )
              )) ILIKE '%%' || public.immutable_unaccent(lower(%L)) || '%%'
            )
          )
          ELSE true
        END
        AND CASE
          WHEN %L IS NOT NULL AND array_length(%L::text[], 1) > 0 THEN
            NOT EXISTS (
              SELECT 1 FROM unnest(%L::text[]) AS k
              WHERE NOT EXISTS (
                SELECT 1
                FROM jsonb_array_elements_text(COALESCE(s.content->'keywords', '[]'::jsonb)) AS kw
                WHERE public.immutable_unaccent(lower(kw)) ILIKE '%%' || public.immutable_unaccent(lower(k)) || '%%'
              )
            )
          ELSE true
        END
        AND CASE
          WHEN %L IS NOT NULL THEN s.publication_date >= %L
          ELSE true
        END
        AND CASE
          WHEN %L IS NOT NULL THEN s.publication_date <= %L
          ELSE true
        END
    ),
    counted AS (
      SELECT COUNT(*)::BIGINT AS total_count FROM filtered
    ),
    paged AS (
      SELECT s.*
      FROM public.stiri s
      INNER JOIN filtered f ON f.id = s.id
      ORDER BY s.%I %s, s.id ASC
      LIMIT %s OFFSET %s
    )
    SELECT jsonb_build_object(
      'items', COALESCE(
        (SELECT jsonb_agg(public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) ORDER BY p.%I %s, p.id ASC) FROM paged p),
        '[]'::jsonb
      ),
      'total_count', (SELECT total_count FROM counted)
    )
  $f$,
    p_query, p_query, p_query, p_query,
    p_keywords, p_keywords, p_keywords,
    p_date_from, p_date_from, p_date_to, p_date_to,
    v_order_by, upper(v_order_dir), p_limit, p_offset,
    v_order_by, upper(v_order_dir)
  );

  EXECUTE v_sql INTO v_result;
  RETURN v_result;
END;
$$;

-- -----------------------------------------------------
-- stiri_by_category_slug: items ca list projection
-- -----------------------------------------------------
CREATE OR REPLACE FUNCTION public.stiri_by_category_slug(
  p_slug text,
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0,
  p_order_by text DEFAULT 'publication_date',
  p_order_dir text DEFAULT 'desc'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order_by TEXT := LOWER(COALESCE(p_order_by, 'publication_date'));
  v_order_dir TEXT := LOWER(COALESCE(p_order_dir, 'desc'));
  v_sql TEXT;
  v_result JSONB;
BEGIN
  IF v_order_by NOT IN ('publication_date', 'created_at', 'title', 'id') THEN
    v_order_by := 'publication_date';
  END IF;
  IF v_order_dir NOT IN ('asc', 'desc') THEN
    v_order_dir := 'desc';
  END IF;

  v_sql := format($f$
    WITH filtered AS (
      SELECT s.id
      FROM public.stiri s
      WHERE public.slugify(s.content ->> 'category') = public.slugify(%L)
    ),
    counted AS (
      SELECT COUNT(*)::BIGINT AS total_count FROM filtered
    ),
    paged AS (
      SELECT s.*
      FROM public.stiri s
      INNER JOIN filtered f ON f.id = s.id
      ORDER BY s.%I %s, s.id ASC
      LIMIT %s OFFSET %s
    )
    SELECT jsonb_build_object(
      'items', COALESCE(
        (SELECT jsonb_agg(public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) ORDER BY p.%I %s, p.id ASC) FROM paged p),
        '[]'::jsonb
      ),
      'total_count', (SELECT total_count FROM counted)
    )
  $f$, p_slug, v_order_by, upper(v_order_dir), p_limit, p_offset, v_order_by, upper(v_order_dir));

  EXECUTE v_sql INTO v_result;
  RETURN v_result;
END;
$$;

-- -----------------------------------------------------
-- get_personalized_stiri: list projection
-- -----------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_personalized_stiri(
  user_uuid uuid,
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0,
  p_order_by text DEFAULT 'publication_date',
  p_order_dir text DEFAULT 'desc'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_categories JSONB;
  v_order_by TEXT := LOWER(COALESCE(p_order_by, 'publication_date'));
  v_order_dir TEXT := LOWER(COALESCE(p_order_dir, 'desc'));
  v_sql TEXT;
  v_result JSONB;
BEGIN
  SELECT preferred_categories INTO v_categories
  FROM public.user_preferences
  WHERE id = user_uuid;

  IF v_order_by NOT IN ('publication_date', 'created_at', 'title', 'id', 'view_count') THEN
    v_order_by := 'publication_date';
  END IF;
  IF v_order_dir NOT IN ('asc', 'desc') THEN
    v_order_dir := 'desc';
  END IF;

  IF v_categories IS NOT NULL AND jsonb_array_length(v_categories) > 0 THEN
    v_sql := format($f$
      WITH filtered AS (
        SELECT s.id
        FROM public.stiri s
        WHERE s.content ->> 'category' = ANY(
          SELECT jsonb_array_elements_text(%L::jsonb)
        )
      ),
      counted AS (
        SELECT COUNT(*)::BIGINT AS total_count FROM filtered
      ),
      paged AS (
        SELECT s.*
        FROM public.stiri s
        INNER JOIN filtered f ON f.id = s.id
        ORDER BY s.%I %s, s.id ASC
        LIMIT %s OFFSET %s
      )
      SELECT jsonb_build_object(
        'items', COALESCE(
          (SELECT jsonb_agg(public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) ORDER BY p.%I %s, p.id ASC) FROM paged p),
          '[]'::jsonb
        ),
        'total_count', (SELECT total_count FROM counted)
      )
    $f$, v_categories, v_order_by, upper(v_order_dir), p_limit, p_offset, v_order_by, upper(v_order_dir));
  ELSE
    v_sql := format($f$
      WITH counted AS (
        SELECT COUNT(*)::BIGINT AS total_count FROM public.stiri
      ),
      paged AS (
        SELECT s.*
        FROM public.stiri s
        ORDER BY s.%I %s, s.id ASC
        LIMIT %s OFFSET %s
      )
      SELECT jsonb_build_object(
        'items', COALESCE(
          (SELECT jsonb_agg(public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) ORDER BY p.%I %s, p.id ASC) FROM paged p),
          '[]'::jsonb
        ),
        'total_count', (SELECT total_count FROM counted)
      )
    $f$, v_order_by, upper(v_order_dir), p_limit, p_offset, v_order_by, upper(v_order_dir));
  END IF;

  EXECUTE v_sql INTO v_result;
  RETURN v_result;
END;
$$;

-- -----------------------------------------------------
-- get_personalized_stiri_with_category: list projection + category
-- -----------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_personalized_stiri_with_category(
  user_uuid uuid,
  p_limit integer DEFAULT 10,
  p_offset integer DEFAULT 0,
  p_order_by text DEFAULT 'publication_date',
  p_order_dir text DEFAULT 'desc'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_categories JSONB;
  v_order_by TEXT := LOWER(COALESCE(p_order_by, 'publication_date'));
  v_order_dir TEXT := LOWER(COALESCE(p_order_dir, 'desc'));
  v_sql TEXT;
  v_result JSONB;
BEGIN
  SELECT preferred_categories INTO v_categories
  FROM public.user_preferences
  WHERE id = user_uuid;

  IF v_order_by NOT IN ('publication_date', 'created_at', 'title', 'id', 'view_count') THEN
    v_order_by := 'publication_date';
  END IF;
  IF v_order_dir NOT IN ('asc', 'desc') THEN
    v_order_dir := 'desc';
  END IF;

  IF v_categories IS NOT NULL AND jsonb_array_length(v_categories) > 0 THEN
    v_sql := format($f$
      WITH filtered AS (
        SELECT s.id
        FROM public.stiri s
        WHERE EXISTS (
          SELECT 1
          FROM jsonb_array_elements_text(%L::jsonb) AS pref_cat
          WHERE
            s.content ->> 'category' = pref_cat
            OR LOWER(UNACCENT(REPLACE(REPLACE(pref_cat, '-', ', '), '  ', ' '))) =
               LOWER(UNACCENT(s.content ->> 'category'))
            OR LOWER(UNACCENT(REPLACE(REPLACE(s.content ->> 'category', ', ', '-'), ' ', '-'))) =
               LOWER(UNACCENT(pref_cat))
        )
      ),
      counted AS (
        SELECT COUNT(*)::BIGINT AS total_count FROM filtered
      ),
      paged AS (
        SELECT s.*
        FROM public.stiri s
        INNER JOIN filtered f ON f.id = s.id
        ORDER BY s.%I %s, s.id ASC
        LIMIT %s OFFSET %s
      )
      SELECT jsonb_build_object(
        'items', COALESCE(
          (SELECT jsonb_agg(
            public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) || jsonb_build_object('category', p.content ->> 'category')
            ORDER BY p.%I %s, p.id ASC
          ) FROM paged p),
          '[]'::jsonb
        ),
        'total_count', (SELECT total_count FROM counted)
      )
    $f$, v_categories, v_order_by, upper(v_order_dir), p_limit, p_offset, v_order_by, upper(v_order_dir));
  ELSE
    v_sql := format($f$
      WITH counted AS (
        SELECT COUNT(*)::BIGINT AS total_count FROM public.stiri
      ),
      paged AS (
        SELECT s.*
        FROM public.stiri s
        ORDER BY s.%I %s, s.id ASC
        LIMIT %s OFFSET %s
      )
      SELECT jsonb_build_object(
        'items', COALESCE(
          (SELECT jsonb_agg(
            public.stiri_list_json(p.id, p.title, p.publication_date, p.created_at, p.filename, p.view_count, p.predicted_views, p.content) || jsonb_build_object('category', p.content ->> 'category')
            ORDER BY p.%I %s, p.id ASC
          ) FROM paged p),
          '[]'::jsonb
        ),
        'total_count', (SELECT total_count FROM counted)
      )
    $f$, v_order_by, upper(v_order_dir), p_limit, p_offset, v_order_by, upper(v_order_dir));
  END IF;

  EXECUTE v_sql INTO v_result;
  RETURN v_result;
END;
$$;
