import assert from 'node:assert/strict';
import test from 'node:test';
import {blockConversion, conversionTypes} from '../todos/block-conversion.mjs';
const ordering = 'page paragraph heading1 heading2 heading3 bullet number todo quote code divider photo toggle toggleHeading1 toggleHeading2 toggleHeading3'.split(' ');
test('literal policy expectations cover all 256 ordered type pairs',()=>{
  assert.deepEqual(conversionTypes,ordering);
  const expected = [
    '=PPPPPPPPPPPPPPP', 'I=IIIIIIIIIIIIII', 'II=IIIIIIIIIIIII', 'III=IIIIIIIIIIII', 'IIII=IIIIIIIIIII',
    'IIIII=IIIIIIIIII', 'IIIIII=IIIIIIIII', 'IIIIIII=IIIIIIII', 'IIIIIIII=IIIIIII', 'IIIIIIIII=IIIIII',
    'IIIIIIIIII=IIIII', 'IIIIIIIIIII=IIII', 'IIIIIIIIIIII=III', 'IIIIIIIIIIIII=II', 'IIIIIIIIIIIIII=I', 'IIIIIIIIIIIIIII=',
  ];
  const signature = (from,to, context={}) => {
    const result = blockConversion(from,to,context);
    return result.allowed ? {same:'=','image-wrap':'W','in-place':'I'}[result.reason] : 'P';
  };
  for(const [i,from] of ordering.entries()) {
    assert.equal(ordering.map(to=>signature(from,to)).join(''),expected[i]);
    if (from==='photo')
      assert.equal(ordering.map(to=>signature(from,to,{hasStoredMedia:true})).join(''),'WWWWWWWWWPP=WWWW');
    for(const to of ordering){
      if(from===to || from==='page' || from==='photo') continue;
      const leaf=to==='divider' || to==='photo';
      for(const context of [{text:'**content**'},{hasChildren:true},{hasStoredMedia:true},{hasDiscussion:true}])
        assert.equal(signature(from,to,context),leaf?'P':'I',JSON.stringify({from,to,context}));
      assert.equal(signature(from,to,{text:'x'.repeat(501)}),leaf||to==='page'?'P':'I');
      assert.equal(signature(from,to,{group:true}),
        leaf||to==='page'||from==='divider'?'P':'I');
    }
  }
});
