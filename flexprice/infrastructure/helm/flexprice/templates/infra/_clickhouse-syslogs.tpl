{{/* ClickHouse background-pool and system-log tuning, shared by both in-cluster
     ClickHouse modes.

     Two separate problems live here, and the first one is a trap:

     1. background_pool_size is the number of THREADS that merge and mutate parts.
        The image derives it from the NODE's core count, not the container's CPU
        limit — an 8-core node yields 16 threads inside a limits.cpu: 2 pod, so
        background merges alone can saturate the quota and starve real queries.
        But the pool cannot simply be shrunk: MergeTreeSettings::sanityCheck
        rejects startup unless three <merge_tree> entries are each <= 
        background_pool_size * background_merges_mutations_concurrency_ratio, and
        their image defaults (20, 8, 25) assume a large pool. Setting a small pool
        without clamping them produces a pod that CrashLoops with
        "The value of 'number_of_free_entries_in_pool_to_execute_mutation' setting
        (20) is greater than the value of 'background_pool_size'*
        'background_merges_mutations_concurrency_ratio' (2) ... (BAD_ARGUMENTS)".
        flexprice.clickhouseMergeTreePool below emits that clamp, so callers only
        have to pick a thread count.

     2. The system.*_log tables are the server writing about itself, not billing
        data. The image leaves every one of them enabled, metric_log collected
        every 1000 ms, each flushed every 7500 ms, with no TTL and
        PARTITION BY toYYYYMM(event_date). Every flush is therefore a new part
        inside one ever-growing monthly partition, and the merge pool compacts
        telemetry forever. Measured on a 10-day-old install holding ~940 meter
        rows: 445M rows in asynchronous_metric_log, 74M in text_log, and 100% of a
        2 CPU limit held by MergeMutate threads. It feeds itself too — text_log is
        written at `trace`, so the merge pipeline logs ~200k Debug lines an hour
        into a table whose inserts cause more merges.

     NOTE on existing installs: partition_by and ttl reach only a table created from
     now on. ClickHouse does not rewrite an existing one — on a mismatched definition it
     renames the old table to <name>_0 and creates a fresh table under the canonical
     name. Measured on a 10-day-old install upgraded to this override: text_log_0 kept
     75.5M rows across 36 parts in one monthly partition, and although nothing writes to
     it any more it stays in the merge queue, so the two clamped MergeMutate threads spent
     their whole budget compacting dead telemetry instead of the new tables. So after this
     renders, drop the orphans once — the plain <name> tables are the live ones and must
     not be dropped:

       DROP TABLE IF EXISTS system.asynchronous_metric_log_0
       DROP TABLE IF EXISTS system.text_log_0
       DROP TABLE IF EXISTS system.metric_log_0
       DROP TABLE IF EXISTS system.part_log_0
       DROP TABLE IF EXISTS system.query_log_0
       DROP TABLE IF EXISTS system.error_log_0
       DROP TABLE IF EXISTS system.processors_profile_log_0
       DROP TABLE IF EXISTS system.opentelemetry_span_log_0
       DROP TABLE IF EXISTS system.asynchronous_insert_log_0

     A table that querySampling=false removes from the config also survives on disk,
     unwritten but taking space: trace_log keeps its last flush. Drop it too.

     TRUNCATE is not the remedy. It empties the old table but leaves its monthly
     PARTITION BY in place, so the new parts land in one wide partition again and the
     merge pressure returns.
*/}}
{{- define "flexprice.clickhouseMergeTreePool" -}}
{{- $pool := int .pool | max 1 -}}
{{- $ratio := int .ratio | max 1 -}}
{{- $tasks := mul $pool $ratio -}}
{{- $free := sub $tasks 1 | max 1 -}}
{{- $mutation := min 20 $free -}}
{{- $lower := min 8 $free -}}
{{- $optimize := min 25 $free -}}
{{- if or (lt $mutation 20) (lt $lower 8) (lt $optimize 25) -}}
<!-- Rendered by the flexprice chart: MergeTreeSettings::sanityCheck requires each
     of these to be <= background_pool_size *
     background_merges_mutations_concurrency_ratio ({{ $tasks }} here). -->
<number_of_free_entries_in_pool_to_execute_mutation>{{ $mutation }}</number_of_free_entries_in_pool_to_execute_mutation>
<number_of_free_entries_in_pool_to_lower_max_size_of_merge>{{ $lower }}</number_of_free_entries_in_pool_to_lower_max_size_of_merge>
<number_of_free_entries_in_pool_to_execute_optimize_entire_partition>{{ $optimize }}</number_of_free_entries_in_pool_to_execute_optimize_entire_partition>
{{- end -}}
{{- end -}}
{{- define "flexprice.clickhouseSystemLogsConfig" -}}
{{- $sl := .Values.clickhouse.standalone.systemLogs | default dict -}}
{{/* hasKey rather than default throughout: Helm's `default` treats false and 0 as
     empty, so `| default true` would silently rewrite an explicit `enabled: false`
     back on — the same reason altinity.dataTypeDefaultNullable is read with hasKey. */}}
{{- $enabled := true -}}
{{- if hasKey $sl "enabled" }}{{ $enabled = $sl.enabled }}{{ end -}}
{{- if $enabled -}}
{{- $pool := 2 -}}
{{- if hasKey $sl "backgroundPoolSize" }}{{ $pool = int $sl.backgroundPoolSize }}{{ end -}}
{{- if lt $pool 1 -}}
{{- fail "clickhouse.standalone.systemLogs.backgroundPoolSize must be >= 1; set systemLogs.enabled=false to leave the pool at the image default" -}}
{{- end -}}
{{- $ratio := 1 -}}
{{- if hasKey $sl "mergesMutationsRatio" }}{{ $ratio = int $sl.mergesMutationsRatio }}{{ end -}}
{{- if lt $ratio 1 -}}
{{- fail "clickhouse.standalone.systemLogs.mergesMutationsRatio must be >= 1" -}}
{{- end -}}
{{- $retention := 7 -}}
{{- if hasKey $sl "retentionDays" }}{{ $retention = int $sl.retentionDays }}{{ end -}}
{{- if lt $retention 0 -}}
{{- fail "clickhouse.standalone.systemLogs.retentionDays must be 0 (keep the image default of no TTL) or a positive number of days" -}}
{{- end -}}
{{- $diag := 30 -}}
{{- if hasKey $sl "diagnosticsRetentionDays" }}{{ $diag = int $sl.diagnosticsRetentionDays }}{{ end -}}
{{- if lt $diag 0 -}}
{{- fail "clickhouse.standalone.systemLogs.diagnosticsRetentionDays must be 0 (keep the image default of no TTL) or a positive number of days" -}}
{{- end -}}
{{- $interval := 60000 -}}
{{- if hasKey $sl "metricsIntervalMs" }}{{ $interval = int $sl.metricsIntervalMs }}{{ end -}}
{{- if lt $interval 1000 -}}
{{- fail "clickhouse.standalone.systemLogs.metricsIntervalMs must be >= 1000 ms; below a second it buys no relief from the merge load" -}}
{{- end -}}
{{- $level := $sl.textLogLevel | default "warning" | toString -}}
{{- if not (has $level (list "none" "fatal" "critical" "error" "warning" "notice" "information" "debug" "trace")) -}}
{{- fail (printf "clickhouse.standalone.systemLogs.textLogLevel must be one of none, fatal, critical, error, warning, notice, information, debug, trace; got %q" $level) -}}
{{- end -}}
{{- $sampling := false -}}
{{- if hasKey $sl "querySampling" }}{{ $sampling = $sl.querySampling }}{{ end -}}
<clickhouse>
  <!-- Rendered by the flexprice chart from clickhouse.standalone.systemLogs. -->
  <background_pool_size>{{ $pool }}</background_pool_size>
  <background_merges_mutations_concurrency_ratio>{{ $ratio }}</background_merges_mutations_concurrency_ratio>
  {{- $clamp := include "flexprice.clickhouseMergeTreePool" (dict "pool" $pool "ratio" $ratio) }}
  {{- if $clamp }}
  <merge_tree>
    {{- $clamp | nindent 4 }}
  </merge_tree>
  {{- end }}
  <metric_log>
    <collect_interval_milliseconds>{{ $interval }}</collect_interval_milliseconds>
    <flush_interval_milliseconds>{{ $interval }}</flush_interval_milliseconds>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $retention 0 }}
    <ttl>event_date + INTERVAL {{ $retention }} DAY DELETE</ttl>
    {{- end }}
  </metric_log>
  <asynchronous_metric_log>
    <!-- No collect_interval here: SystemLog only reads that key for metric_log and
         error_log, so asynchronous_metric_log samples once per flush. -->
    <flush_interval_milliseconds>{{ $interval }}</flush_interval_milliseconds>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $retention 0 }}
    <ttl>event_date + INTERVAL {{ $retention }} DAY DELETE</ttl>
    {{- end }}
  </asynchronous_metric_log>
  <text_log>
    <level>{{ $level }}</level>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $retention 0 }}
    <ttl>event_date + INTERVAL {{ $retention }} DAY DELETE</ttl>
    {{- end }}
  </text_log>
  <part_log>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $retention 0 }}
    <ttl>event_date + INTERVAL {{ $retention }} DAY DELETE</ttl>
    {{- end }}
  </part_log>
  <query_log>
    <!-- Left alone, query_log is the one table that still grows after the others are
         bounded: log_queries is on in both modes, the image flushes every 7500 ms, and
         with no TTL and a monthly partition it accumulates one row per API call. Measured
         on a kind install holding 941 meter_usage rows: 23.7k query_log rows and rising
         every minute while every bounded table sat under a megabyte. It is also the only
         one of these whose growth tracks traffic rather than uptime, so it is the first
         to matter on a busy stack. -->
    <flush_interval_milliseconds>{{ $interval }}</flush_interval_milliseconds>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $retention 0 }}
    <ttl>event_date + INTERVAL {{ $retention }} DAY DELETE</ttl>
    {{- end }}
  </query_log>
  {{- /* Four further system logs, bounded on their own clock because they are the
       tables you consult after an incident rather than the ones a dashboard polls.
       All four are on by default in 24.9 — verified against a running container, since
       SystemLog starts a table when its config element exists, and adding an element for
       a log that was off would create a new growing table instead of bounding one. They
       get a partition and a TTL but no flush_interval: slowing their writes would delay
       the record of a failure, which is the only reason to read these tables at all, and
       unlike the five above they are not a per-second sampler whose parts pile up.
       Monthly partitions do expire under a TTL, one month late and as a mutation; daily
       partitions expire as a metadata drop. On a 2 CPU / 1 clamped-merge-thread pod the
       mutation is the part worth avoiding. */}}
  <error_log>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $diag 0 }}
    <ttl>event_date + INTERVAL {{ $diag }} DAY DELETE</ttl>
    {{- end }}
  </error_log>
  <processors_profile_log>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $diag 0 }}
    <ttl>event_date + INTERVAL {{ $diag }} DAY DELETE</ttl>
    {{- end }}
  </processors_profile_log>
  <asynchronous_insert_log>
    <partition_by>toYYYYMMDD(event_date)</partition_by>
    {{- if gt $diag 0 }}
    <ttl>event_date + INTERVAL {{ $diag }} DAY DELETE</ttl>
    {{- end }}
  </asynchronous_insert_log>
  <opentelemetry_span_log>
    {{- /* Not <partition_by>/<ttl> siblings like the three blocks above. This is the one
         system log whose table engine is declared in the image itself
         (/etc/clickhouse-server/config.xml:1226 in 24.9-alpine: "engine MergeTree /
         partition by toYYYYMM(finish_date) / order by (finish_date, finish_time_us,
         trace_id)"), and SystemLog refuses to start when a table has an <engine> *and* a
         partition_by setting — Code: 36 BAD_ARGUMENTS, "If 'engine' is specified for system
         table, PARTITION BY parameters should be specified directly inside 'engine'", thrown
         from createSystemLog<OpenTelemetrySpanLog> during metadata load, so the pod exits
         ~45s after start and CrashLoops. The whole clause is therefore overridden here and
         the image's ORDER BY copied verbatim: that <engine> exists because a span has two
         timestamps and sorting by finish avoids inserting data too far into the past.
         finish_date, not event_date: this is also the one table of the four whose partition
         column is the span's own end. */}}
    <engine>
      engine MergeTree
      partition by toYYYYMMDD(finish_date)
      order by (finish_date, finish_time_us, trace_id)
      {{- if gt $diag 0 }}
      ttl finish_date + INTERVAL {{ $diag }} DAY DELETE
      {{- end }}
    </engine>
  </opentelemetry_span_log>
  {{- if not $sampling }}
  <!-- remove, not <enabled>0</enabled>: SystemLog starts a table when its config
       element exists and reads no "enabled" key, so an enabled child is inert.
       Removing the element is what actually stops trace_log/query_thread_log. -->
  <trace_log remove="1"/>
  <query_thread_log remove="1"/>
  {{- end }}
</clickhouse>
{{- end -}}
{{- end -}}
