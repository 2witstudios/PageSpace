import { describe, it } from 'vitest';
import { assert } from '@/test/riteway';
import { CORE_TOOL_NAMES } from '../stub-tools';

describe('CORE_TOOL_NAMES', () => {
  it('contains exactly the 13 designated core tools', () => {
    assert({
      given: 'the CORE_TOOL_NAMES set',
      should: 'list exactly the 13 core tools',
      actual: [...CORE_TOOL_NAMES].sort(),
      expected: [
        'copy_content',
        'create_page',
        'get_page_details',
        'insert_content',
        'list_drives',
        'list_pages',
        'load_skill',
        'multi_drive_search',
        'open_page_in_tab',
        'read_page',
        'regex_search',
        'replace_lines',
        'show_page',
      ],
    });
  });
});
