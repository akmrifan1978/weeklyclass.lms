import { useLocalSearchParams } from 'expo-router';

import { EventsScreen } from '@/features/events/EventsScreen';

export default function Events() {
  /*
   * `?event=<id>` opens that event on its own.
   *
   * The calendar and the dashboard link to a particular event, and landing
   * on a list of every event leaves the reader to find the one they tapped.
   * Without the parameter this is the full list, exactly as before.
   */
  const { event } = useLocalSearchParams<{ event?: string }>();

  return <EventsScreen basePath="/(teacher)" focusId={event ? String(event) : null} />;
}
