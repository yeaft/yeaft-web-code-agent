function citedEvents(lookup, ids) {
  return (ids || []).map((id) => lookup.get(id)).filter(Boolean);
}

const Evidence = {
  props: { title: String, analysis: String, ids: Array, lookup: Map },
  emits: ['reference', 'stars'],
  computed: {
    citations() { return citedEvents(this.lookup, this.ids); },
  },
  template: `
    <div v-if="citations.length" class="cw-intel-evidence">
      <span>{{ $t('cosmos.web.intelligence.evidence') }}</span>
      <button v-for="cite in citations" :key="cite.event.id" type="button" class="cw-intel-ref"
        :aria-label="$t('cosmos.web.intelligence.sourceRef', { number: cite.number, title: cite.event.title })"
        @click="$emit('reference', cite.number)">{{ cite.number }}</button>
      <button type="button" class="cw-text-btn" @click="$emit('stars', title, analysis, ids)">
        {{ $t('cosmos.web.intelligence.stars') }} <span aria-hidden="true">↗</span>
      </button>
    </div>`,
};

export default {
  name: 'CosmosWebIntelligenceIssue',
  components: { Evidence },
  props: { issue: { type: Object, required: true }, watches: Array, liveIds: Set, busy: Boolean },
  emits: ['watch', 'stars', 'open'],
  computed: {
    references() {
      const ids = new Set(['highlights', 'insights', 'outlooks', 'updates']
        .flatMap((key) => (this.issue[key] || []).flatMap((item) => item.eventIds || [])));
      return (this.issue.events || []).filter((event) => ids.has(event.id))
        .map((event, index) => ({ event, number: index + 1 }));
    },
    lookup() { return new Map(this.references.map((ref) => [ref.event.id, ref])); },
  },
  methods: {
    focusReference(number) {
      this.$refs.references.open = true;
      this.$refs.references.querySelector('[data-reference="' + number + '"]')?.focus();
    },
    viewStars(...link) { this.$emit('stars', ...link); },
    isWatched(index) { return this.watches?.some((watch) => watch.issueId === this.issue.id && watch.index === index); },
    watchClaim(id) { return this.watches?.find((watch) => watch.id === id)?.claim; },
    sourceDate(time) {
      const date = new Date(time);
      return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '';
    },
  },
  template: `
    <article class="cw-intel-issue" aria-labelledby="cw-intel-headline">
      <header class="cw-intel-masthead">
        <div class="cw-intel-meta">
          <time :datetime="issue.date">{{ issue.date }}</time>
          <span>{{ $t('cosmos.web.intelligence.period.' + issue.period) }}</span>
          <span v-if="issue.alert" class="cw-intel-alert">{{ $t('cosmos.web.intelligence.alert') }}</span>
        </div>
        <h3 id="cw-intel-headline" ref="headline" tabindex="-1">{{ issue.headline }}</h3>
        <p class="cw-intel-deck">{{ issue.overview }}</p>
        <p v-if="issue.reviewed === false" class="cw-intel-note">{{ $t('cosmos.web.intelligence.unreviewed') }}</p>
      </header>

      <section v-if="issue.highlights?.length" class="cw-intel-section">
        <h4>{{ $t('cosmos.web.intelligence.highlights') }}</h4>
        <ul class="cw-intel-highlights">
          <li v-for="(entry, index) in issue.highlights" :key="index">
            <p>{{ entry.text }}</p>
            <Evidence :title="issue.headline" :analysis="entry.text" :ids="entry.eventIds" :lookup="lookup"
              @reference="focusReference" @stars="viewStars" />
          </li>
        </ul>
      </section>

      <section v-if="issue.insights?.length" class="cw-intel-section">
        <h4>{{ $t('cosmos.web.intelligence.insights') }}</h4>
        <div v-for="(entry, index) in issue.insights" :key="index" class="cw-intel-entry">
          <h5>{{ entry.title }}</h5>
          <p>{{ entry.analysis }}</p>
          <dl class="cw-intel-context">
            <div><dt>{{ $t('cosmos.web.intelligence.alternative') }}</dt><dd>{{ entry.alternative }}</dd></div>
            <div><dt>{{ $t('cosmos.web.intelligence.impact') }}</dt><dd>{{ entry.impact }}</dd></div>
          </dl>
          <Evidence :title="entry.title" :analysis="entry.analysis" :ids="entry.eventIds" :lookup="lookup"
            @reference="focusReference" @stars="viewStars" />
        </div>
      </section>

      <section v-if="issue.outlooks?.length" class="cw-intel-section">
        <h4>{{ $t('cosmos.web.intelligence.outlooks') }}</h4>
        <div v-for="(entry, index) in issue.outlooks" :key="index" class="cw-intel-entry">
          <span class="cw-intel-meta">{{ $t('cosmos.web.intelligence.horizon', { days: entry.horizonDays }) }}</span>
          <h5>{{ entry.claim }}</h5>
          <p>{{ entry.reason }}</p>
          <dl class="cw-intel-context">
            <div><dt>{{ $t('cosmos.web.intelligence.support') }}</dt><dd>{{ entry.support }}</dd></div>
            <div><dt>{{ $t('cosmos.web.intelligence.counter') }}</dt><dd>{{ entry.counter }}</dd></div>
          </dl>
          <Evidence :title="entry.claim" :analysis="entry.reason" :ids="entry.eventIds" :lookup="lookup"
            @reference="focusReference" @stars="viewStars" />
          <p v-if="isWatched(index)" class="cw-intel-meta">{{ $t('cosmos.web.intelligence.watchAdded') }}</p>
          <button v-else type="button" class="cw-btn cw-btn-subtle" :disabled="busy" @click="$emit('watch', issue.id, index)">
            {{ $t('cosmos.web.intelligence.watchAdd') }}
          </button>
        </div>
      </section>

      <section v-if="issue.updates?.length" class="cw-intel-section">
        <h4>{{ $t('cosmos.web.intelligence.updates') }}</h4>
        <div v-for="entry in issue.updates" :key="entry.watchId" class="cw-intel-entry">
          <h5 v-if="watchClaim(entry.watchId)">{{ watchClaim(entry.watchId) }}</h5>
          <span class="cw-intel-meta">{{ $t('cosmos.web.intelligence.watchStatus.' + entry.status) }}</span>
          <p>{{ entry.reason }}</p>
          <Evidence :title="watchClaim(entry.watchId) || issue.headline" :analysis="entry.reason" :ids="entry.eventIds"
            :lookup="lookup" @reference="focusReference" @stars="viewStars" />
        </div>
      </section>

      <details v-if="references.length" ref="references" class="cw-intel-sources">
        <summary>{{ $t('cosmos.web.intelligence.references', { count: references.length }) }}</summary>
        <ol>
          <li v-for="{ event, number } in references" :key="event.id" :data-reference="number" tabindex="-1">
            <strong>{{ event.title }}</strong>
            <div class="cw-intel-meta">
              <span v-if="event.source">{{ event.source }}</span>
              <time v-if="sourceDate(event.publishedAt)" :datetime="sourceDate(event.publishedAt)">{{ sourceDate(event.publishedAt) }}</time>
              <span v-if="event.domain">{{ event.domain }}</span>
              <span v-if="event.sourceCount > 1">{{ $t('cosmos.web.intelligence.sourceCount', { count: event.sourceCount }) }}</span>
            </div>
            <p v-if="event.summary">{{ event.summary }}</p>
            <button type="button" class="cw-text-btn" v-if="liveIds?.has(event.id)" @click="$emit('open', event.id)">
              {{ $t('cosmos.web.intelligence.openNews') }}
            </button>
          </li>
        </ol>
      </details>
    </article>`,
};
