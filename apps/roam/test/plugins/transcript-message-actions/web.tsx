// An action of a plugin's own at each sent message (test code): `MessageActions` replaced through `Components`, saying
// what it was given on its element.

import { Message } from "@earendil-works/elanor-react";
import { defineFacet } from "@earendil-works/pi-roam/v1";
import { Components, componentOf } from "@earendil-works/pi-roam/v1/web";
import { MessageActions } from "@earendil-works/pi-roam/v1/web/transcript";

export default defineFacet((_host, self) => {
	self.contribute(Components, [
		componentOf(
			MessageActions,
			({ session, conversation, entry }) => (
				<Message.Actions data-test-message-actions={`${session}/${conversation}/${entry.id}`} />
			),
			{ replaces: true },
		),
	]);
});
