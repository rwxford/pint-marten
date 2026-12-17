<script lang="ts">
	import { resolve } from '$app/paths';
	import { onMount } from 'svelte';
	import { getDb } from '#lib/data/db.ts';
	import { getRoutingKey, normalizeRoutingKey, setRoutingKey } from '#lib/travel/settings.ts';

	let saved = $state<string | null>(null);
	let loaded = $state(false);
	let draft = $state('');
	let show = $state(false);
	let message = $state<string | null>(null);
	let error = $state<string | null>(null);

	onMount(async () => {
		saved = await getRoutingKey(getDb());
		loaded = true;
	});

	/**
	 * Shows only the last 8 characters of a saved key, enough to tell keys apart (HeiGIT keys
	 * all start alike) without putting the key on screen.
	 */
	const masked = (key: string) => `…${key.slice(-8)}`;

	async function save(event: SubmitEvent) {
		event.preventDefault();
		error = null;
		message = null;
		const key = normalizeRoutingKey(draft);
		if (!key) {
			error = 'That doesn’t look like an openrouteservice key. Copy it again from your dashboard.';
			return;
		}
		await setRoutingKey(getDb(), key);
		saved = key;
		draft = '';
		show = false;
		message = 'Key saved on this device. Travel times on the map now come from openrouteservice.';
	}

	async function remove() {
		await setRoutingKey(getDb(), null);
		saved = null;
		error = null;
		message = 'Key removed. Travel times are estimated from distance.';
	}
</script>

<svelte:head>
	<title>Settings · Pint Marten</title>
</svelte:head>

<main class="page">
	<h1>Settings</h1>

	<section class="card" aria-labelledby="routing-heading">
		<h2 id="routing-heading">Travel times</h2>
		<p>
			Pint Marten works out walking and driving times with
			<a href="https://openrouteservice.org/" rel="noopener noreferrer external" target="_blank"
				>openrouteservice</a
			>, a free routing service built on OpenStreetMap. It needs a free personal key. Without one,
			times are estimated from straight-line distance.
		</p>
		<ol class="steps">
			<li>
				<a href="https://account.heigit.org/" rel="noopener noreferrer external" target="_blank"
					>Sign up or log in at HeiGIT</a
				>, which runs openrouteservice.
			</li>
			<li>On the API Key tab, copy your key (the free plan is plenty).</li>
			<li>Paste it below.</li>
		</ol>
		<p class="muted small">
			The key is stored only on this device. Travel searches send openrouteservice your location
			rounded to about 100 m and the locations of nearby venues, never your history.
		</p>

		{#if loaded}
			{#if saved}
				<p role="status">Key saved: <code>{masked(saved)}</code></p>
			{/if}
			<form class="key-form" onsubmit={save} novalidate>
				<label class="field">
					<span>{saved ? 'Replace key' : 'openrouteservice key'}</span>
					<input
						type={show ? 'text' : 'password'}
						bind:value={draft}
						autocomplete="off"
						autocapitalize="off"
						spellcheck="false"
						maxlength="1000"
					/>
				</label>
				<label class="toggle">
					<input type="checkbox" bind:checked={show} />
					Show key
				</label>
				<div class="actions">
					<button class="button button-primary" type="submit" disabled={!draft.trim()}>
						Save key
					</button>
					{#if saved}
						<button class="button button-danger" type="button" onclick={remove}>Remove key</button>
					{/if}
				</div>
			</form>
			{#if error}<p class="error" role="alert">{error}</p>{/if}
			{#if message}<p class="muted">{message}</p>{/if}
		{/if}
	</section>

	<p><a href={resolve('/map')}>Back to the map</a></p>
</main>

<style>
	h1 {
		margin: 0.5rem 0 0.25rem;
		font-size: 1.5rem;
	}

	h2 {
		font-size: 1.125rem;
	}

	.steps {
		padding-left: 1.25rem;
	}

	.small {
		font-size: 0.875rem;
	}

	.key-form {
		display: grid;
		gap: 0.75rem;
	}

	.field {
		display: grid;
		gap: 0.25rem;
	}

	.field > span {
		font-size: 0.875rem;
		font-weight: 600;
	}

	input[type='text'],
	input[type='password'] {
		width: 100%;
		min-height: 2.75rem;
		padding: 0.5rem 0.625rem;
		border: 1px solid var(--color-border);
		border-radius: 0.5rem;
		background: var(--color-bg);
		color: var(--color-text);
		font: inherit;
		font-family: ui-monospace, monospace;
	}

	.toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
	}

	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 0.5rem;
	}

	code {
		font-family: ui-monospace, monospace;
	}
</style>
