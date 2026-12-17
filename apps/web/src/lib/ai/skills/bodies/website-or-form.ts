/**
 * website-or-form skill body — Building path: a website, landing page or
 * form, from CANVAS pages to a published site. The renderer, CSP, theming
 * and publish depth stay in canvas-websites; this is the end-to-end recipe.
 */
export const WEBSITE_OR_FORM_SKILL_BODY = `# Website or form

A website in PageSpace is one or more CANVAS pages: inline HTML, CSS and JS that render in the app and publish as a public site at <name>.pagespace.site.

## Recipe

1. **Place it.** \`list_pages\` the drive. A multi-page site gets its own FOLDER (for example "Website") with an assets folder for images; the home canvas is the navigation hub.
2. **Write each page.** \`create_page\` with type CANVAS, then write the HTML with \`replace_lines\`. Write a body fragment, keep every colour in a CSS variable with a \`.dark\` override, and repeat the nav block on each page.
3. **Images.** \`generate_image\` with parentId set to the assets folder, or the user's uploaded FILE pages. Use an <img> tag: external url() in CSS is stripped.
4. **Forms.** Create a SHEET for the responses, call \`provision_form_target\` with sheetPageId, fields and canvasPageId, and paste the returned formHtml into the page verbatim. Add notificationEmail to get an email per submission.
5. **Link pages** as /dashboard/{driveId}/{pageId}; publishing rewrites them to public URLs when both pages are published from the same drive.
6. **Check** with \`read_page\`, then \`show_page\` it to the user.

## Limits and workarounds

- Scripts must be inline. A canvas can't fetch data or load a CDN library, so live data is baked in when the page is written; for numbers that change, regenerate the page on a schedule (load_skill("dashboard-and-reports")).
- Publishing is the user's click: the Publish button on the canvas, with title, description and share image under its publish settings. You have no tool for it, so tell them, and remind them that a published page is a snapshot until they publish again.
- Renderer, CSP, theming and SEO depth: load_skill("canvas-websites").
`;
